/**
 * The provider seam (spec: ai-provider).
 *
 * What is under test is the boundary itself: that provider choice is configuration, that an
 * absent provider is a state rather than a failure, that both transports produce the same shape,
 * and that nothing above the seam can tell which one ran.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { databaseFixture } from '../helpers/db';
import { seedWorkspace } from '../helpers/factories';
import type { AiConfig } from '../../src/config/env';
import {
  AiConfigurationError,
  DEFAULT_ANTHROPIC_MODEL,
  providerState,
  resolveModel,
  supportsEffort,
} from '../../src/ai/config';
import { resolveProvider } from '../../src/ai/resolve';
import { languageModelFor, SdkProvider } from '../../src/ai/sdk';
import { AnthropicProvider } from '../../src/ai/anthropic';
import { startRun, collectRun } from '../../src/ai/run';
import { interpretResult, parseJsonOutput } from '../../src/ai/result';
import { contentDigest } from '../../src/ai/hash';
import type { AiOutcome, AiProvider, AiRequest, AiTask } from '../../src/ai/provider';
import { countJobs } from '../../src/jobs/queue';
import {
  classificationTask,
  MAX_TOKENS_PER_CLASSIFICATION,
} from '../../src/classification/service';
import { MAX_TOKENS_PER_INSIGHT } from '../../src/insights/service';

const db = databaseFixture();

const BOUNDS = { requestTimeoutMs: 50, maxConcurrency: 2, maxRetries: 3 };

const TASK: AiTask = {
  instructionPrefix: 'Answer with a colour.',
  schema: { type: 'object', properties: { colour: { type: 'string' } }, required: ['colour'] },
  schemaName: 'colour',
  maxTokens: 64,
  model: 'test-model',
  effort: 'low',
};

function config(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: undefined,
    baseUrl: undefined,
    apiKey: undefined,
    model: undefined,
    classificationModel: undefined,
    insightsModel: undefined,
    requestTimeoutMs: 60_000,
    maxConcurrency: 4,
    maxRetries: 3,
    insightSpendBoundCents: 500,
    spendPeriodDays: 30,
    inputCentsPerMillionTokens: 0,
    outputCentsPerMillionTokens: 0,
    insightRequestsPerMemberPerHour: 20,
    ...overrides,
  };
}

/** A gateway that answers from a script and records exactly what it was sent. */
function stubGateway(
  reply: (
    body: Record<string, unknown>,
    call: number,
  ) => {
    status?: number;
    body?: string;
    content?: unknown;
    hang?: boolean;
  },
) {
  const sent: Record<string, unknown>[] = [];
  let calls = 0;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    sent.push(body);
    const scripted = reply(body, ++calls);
    if (scripted.hang) {
      // Never resolves on its own; the adapter's AbortSignal is what ends it.
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'TimeoutError';
          reject(error);
        });
      });
    }
    const payload =
      scripted.body ??
      JSON.stringify({
        id: 'chatcmpl-1',
        object: 'chat.completion',
        created: 0,
        model: 'test-model',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: JSON.stringify(scripted.content) },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 11, completion_tokens: 7 },
      });
    return new Response(payload, {
      status: scripted.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, sent, urlHeaders: () => sent };
}

/**
 * The synchronous adapter over a stubbed gateway. Built through `languageModelFor` rather than
 * around it, so the identity → vendor-package mapping is exercised by every adapter test.
 */
function syncProvider(
  gateway: { fetchImpl: typeof fetch },
  bounds: Partial<typeof BOUNDS> = {},
  identity: 'openai' | 'anthropic' | 'openai-compatible' = 'openai-compatible',
): SdkProvider {
  return new SdkProvider(
    identity,
    'test-model',
    languageModelFor(
      identity,
      'test-model',
      { apiKey: 'secret-key', baseUrl: 'https://llm.internal/v1/' },
      gateway.fetchImpl,
    ),
    { ...BOUNDS, ...bounds },
  );
}

async function collectOutcomes(
  provider: SdkProvider,
  requests: readonly AiRequest[],
): Promise<AiOutcome[]> {
  const outcomes: AiOutcome[] = [];
  await provider.run(TASK, requests, async (outcome) => {
    outcomes.push(outcome);
  });
  return outcomes;
}

describe('provider resolution', () => {
  it('returns null when no provider is configured, without throwing', () => {
    expect(resolveProvider('classification', config())).toBeNull();
    expect(providerState('classification', config())).toEqual({ state: 'unconfigured' });
  });

  it('builds an OpenAI-compatible provider from an endpoint, credential, and model', () => {
    const provider = resolveProvider(
      'classification',
      config({
        provider: 'openai-compatible',
        baseUrl: 'https://llm.internal/v1',
        apiKey: 'k',
        model: 'm',
      }),
    );

    expect(provider).toBeInstanceOf(SdkProvider);
    // It answers in place: `run` delivers everything and defers nothing.
    expect(provider!.resume).toBeUndefined();
    expect(provider!.model).toBe('m');
  });

  /**
   * Changing provider is configuration and nothing else — the point of routing every synchronous
   * identity through one adapter (spec: "The model provider is selected by configuration").
   */
  it('builds each synchronous identity from the same adapter, with no code change', () => {
    for (const identity of ['openai', 'anthropic', 'openai-compatible'] as const) {
      const provider = resolveProvider(
        'insights',
        config({ provider: identity, baseUrl: 'https://llm.internal/v1', apiKey: 'k', model: 'm' }),
      );

      expect(provider).toBeInstanceOf(SdkProvider);
      expect(provider!.name).toBe(identity);
      expect(provider!.resume).toBeUndefined();
    }
  });

  it('builds the Anthropic batch provider, defaulting the model when none is configured', () => {
    const provider = resolveProvider(
      'classification',
      config({ provider: 'anthropic-batch', apiKey: 'k' }),
    );

    expect(provider).toBeInstanceOf(AnthropicProvider);
    // It batches, which above the seam is only visible as "it can be resumed".
    expect(typeof provider!.resume).toBe('function');
    expect(provider!.model).toBe(DEFAULT_ANTHROPIC_MODEL);
  });

  /**
   * The two Anthropic identities are the same vendor and the same model, and differ only in when
   * the answer arrives. That difference is the one a deployment has to make on purpose: `anthropic`
   * answers inside the job a member is waiting on, `anthropic-batch` costs half and answers later.
   */
  it('keeps the two Anthropic identities apart by when they answer, not by model', () => {
    const settings = config({ apiKey: 'k' });
    const sync = resolveProvider('insights', { ...settings, provider: 'anthropic' })!;
    const batch = resolveProvider('insights', { ...settings, provider: 'anthropic-batch' })!;

    expect(sync.model).toBe(batch.model);
    expect(sync.resume).toBeUndefined();
    expect(typeof batch.resume).toBe('function');
  });

  /**
   * The same credential and the same model reach Anthropic's ordinary Messages endpoint, not its
   * batch one — asserted on the wire, because "it answers in place now" is a claim about which URL
   * is called, and a deployment keeping its existing `AI_API_KEY` and `AI_MODEL` is relying on it.
   */
  it('sends the non-batching Anthropic identity to the messages endpoint, schema and all', async () => {
    const urls: string[] = [];
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = (async (url: unknown, init: RequestInit) => {
      urls.push(String(url));
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-5',
          content: [{ type: 'text', text: '{"colour":"blue"}' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 11, output_tokens: 7 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const provider = new SdkProvider(
      'anthropic',
      'claude-sonnet-5',
      languageModelFor(
        'anthropic',
        'claude-sonnet-5',
        { apiKey: 'sk-ant-secret', baseUrl: undefined },
        fetchImpl,
      ),
      BOUNDS,
    );
    const outcomes = await collectOutcomes(provider, [{ customId: 'a', content: 'the change' }]);

    expect(urls[0]).toBe('https://api.anthropic.com/v1/messages');
    expect(urls[0]).not.toContain('batches');
    // The schema travels natively here, so it is not also pasted into the instruction block.
    expect(bodies[0]).toMatchObject({ output_config: { format: { type: 'json_schema' } } });
    expect(JSON.stringify(bodies[0]!.system)).toBe(
      JSON.stringify([{ type: 'text', text: TASK.instructionPrefix }]),
    );
    expect(outcomes[0]).toMatchObject({ status: 'ok', value: { colour: 'blue' } });
  });

  it('lets one feature override the model while the other keeps the default', () => {
    const settings = config({
      provider: 'openai-compatible',
      baseUrl: 'https://llm.internal/v1',
      apiKey: 'k',
      model: 'default-model',
      insightsModel: 'big-model',
    });

    expect(resolveModel('classification', settings)).toBe('default-model');
    expect(resolveModel('insights', settings)).toBe('big-model');
  });

  it('names the offending value when the provider identity is unknown', () => {
    const settings = config({ provider: 'mystery', apiKey: 'k', model: 'm' });

    expect(() => resolveProvider('classification', settings)).toThrow(AiConfigurationError);
    expect(() => resolveProvider('classification', settings)).toThrow(/AI_PROVIDER/);
    expect(providerState('classification', settings).state).toBe('misconfigured');
  });

  it('refuses configuration that is set but cannot work', () => {
    expect(() => resolveProvider('classification', config({ provider: 'anthropic' }))).toThrow(
      /AI_API_KEY/,
    );
    expect(() =>
      resolveProvider('classification', config({ provider: 'openai', apiKey: 'k' })),
    ).toThrow(/AI_MODEL/);
    expect(() =>
      resolveProvider(
        'classification',
        config({ provider: 'openai-compatible', apiKey: 'k', model: 'm' }),
      ),
    ).toThrow(/AI_BASE_URL/);
  });
});

describe('the synchronous adapter', () => {
  it('maps a task onto one constrained completion per item', async () => {
    const gateway = stubGateway(() => ({ content: { colour: 'blue' } }));

    const outcomes = await collectOutcomes(syncProvider(gateway), [
      { customId: 'a', content: 'the change' },
    ]);

    expect(outcomes).toEqual([
      // Usage as the gateway reported it: what the ledger settles against (design D11).
      {
        customId: 'a',
        status: 'ok',
        value: { colour: 'blue' },
        usage: { inputTokens: 11, outputTokens: 7 },
      },
    ]);
    expect(gateway.sent[0]).toMatchObject({
      model: 'test-model',
      max_tokens: 64,
      messages: [{ role: 'system' }, { role: 'user', content: 'the change' }],
    });
  });

  /**
   * The bug this exists to keep fixed. A gateway is sent `response_format: {type: 'json_object'}` —
   * "some JSON", with no shape — because the SDK cannot assume an arbitrary endpoint implements
   * strict schemas. Sent that and nothing else, a model invents a shape, which arrives as a
   * non-conforming failure per item and reads exactly like a bad model (design R1).
   */
  it('carries the schema in the instructions when the transport will not', async () => {
    const gateway = stubGateway(() => ({ content: { colour: 'green' } }));

    const outcomes = await collectOutcomes(syncProvider(gateway), [
      { customId: 'a', content: 'x' },
    ]);

    expect(outcomes[0]!.status).toBe('ok');
    const system = (gateway.sent[0]!.messages as { content: string }[])[0]!.content;
    expect(system).toContain('Answer with a colour.');
    expect(system).toContain('"colour"');
  });

  /**
   * And the other half of the same rule: a provider that *does* take a schema natively is given
   * one, rather than the schema being pasted into the prompt of every provider alike.
   */
  it('lets a first-party provider take the schema natively', async () => {
    const gateway = stubGateway(() => ({ content: { colour: 'blue' } }));

    await collectOutcomes(syncProvider(gateway, {}, 'openai'), [{ customId: 'a', content: 'x' }]);

    const sent = gateway.sent[0] as { text?: { format?: { type?: string; schema?: unknown } } };
    expect(sent.text?.format).toMatchObject({ type: 'json_schema', schema: TASK.schema });
  });

  it('retries a transient status within its bounds and then gives up per item', async () => {
    const gateway = stubGateway((_body, call) =>
      call < 2 ? { status: 503, body: 'upstream busy' } : { content: { colour: 'red' } },
    );
    const bounds = { requestTimeoutMs: 30_000, maxRetries: 2 };

    expect(
      (await collectOutcomes(syncProvider(gateway, bounds), [{ customId: 'a', content: 'x' }]))[0]!
        .status,
    ).toBe('ok');
    expect(gateway.sent).toHaveLength(2);

    const alwaysDown = stubGateway(() => ({ status: 503, body: 'upstream busy' }));
    const outcome = (
      await collectOutcomes(syncProvider(alwaysDown, bounds), [{ customId: 'a', content: 'x' }])
    )[0]!;

    // Bounded: it gives up and the item stays eligible, rather than retrying forever.
    expect(outcome.status).toBe('failed');
    expect(alwaysDown.sent).toHaveLength(2);
  });

  it('records a timeout as a per-item failure, leaving the item for a later run', async () => {
    const gateway = stubGateway(() => ({ hang: true }));

    const outcome = (
      await collectOutcomes(syncProvider(gateway, { maxRetries: 1 }), [
        { customId: 'a', content: 'x' },
      ])
    )[0]!;

    expect(outcome).toMatchObject({ customId: 'a', status: 'failed' });
    expect(outcome.status === 'failed' && outcome.reason).toMatch(/did not respond within 50ms/);
  });

  it('treats a non-conforming response as a failure rather than coercing it', async () => {
    const gateway = stubGateway(() => ({
      body: JSON.stringify({
        id: 'x',
        object: 'chat.completion',
        created: 0,
        model: 'test-model',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'not json at all' },
            finish_reason: 'stop',
          },
        ],
      }),
    }));

    const outcome = (
      await collectOutcomes(syncProvider(gateway), [{ customId: 'a', content: 'x' }])
    )[0]!;

    expect(outcome).toMatchObject({ customId: 'a', status: 'failed' });
    expect(outcome.status === 'failed' && outcome.reason).toMatch(/required shape/);
    // No value was invented for it.
    expect('value' in outcome).toBe(false);
  });

  it('never puts the credential in a failure reason', async () => {
    const gateway = stubGateway(() => ({ status: 401, body: 'bad key: secret-key' }));

    const outcome = (
      await collectOutcomes(syncProvider(gateway), [{ customId: 'a', content: 'x' }])
    )[0]!;

    expect(outcome.status).toBe('failed');
    // The reason is built from the status, never from the body or the configuration — and the
    // body here echoes the key back, which is exactly what a gateway does when it rejects one.
    expect(outcome.status === 'failed' && outcome.reason).toBe('Provider returned 401');
    expect(JSON.stringify(outcome)).not.toContain('secret-key');
  });

  it('holds no more than the configured number of requests in flight', async () => {
    let inFlight = 0;
    let peak = 0;
    const fetchImpl = (async () => {
      peak = Math.max(peak, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return new Response(
        JSON.stringify({
          id: 'x',
          object: 'chat.completion',
          created: 0,
          model: 'test-model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: '{"colour":"blue"}' },
              finish_reason: 'stop',
            },
          ],
        }),
        { headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const requests = Array.from({ length: 8 }, (_v, index) => ({
      customId: `pr-${index}`,
      content: 'x',
    }));
    const outcomes = await collectOutcomes(
      syncProvider({ fetchImpl }, { maxConcurrency: 2 }),
      requests,
    );

    expect(outcomes).toHaveLength(8);
    expect(peak).toBeLessThanOrEqual(2);
  });
});

describe('the Anthropic adapter', () => {
  it('maps a task onto a batch request with a cached instruction block', async () => {
    const created: unknown[] = [];
    const client = {
      messages: {
        batches: {
          create: async (body: unknown) => {
            created.push(body);
            return { id: 'batch_1' };
          },
          retrieve: async () => ({ processing_status: 'ended' }),
          results: async () => [
            {
              custom_id: 'a',
              result: {
                type: 'succeeded',
                message: { content: [{ type: 'text', text: '{"colour":"blue"}' }] },
              },
            },
            { custom_id: 'b', result: { type: 'errored' } },
          ],
        },
      },
    };
    const provider = new AnthropicProvider('test-model', { client: client as never });

    const deferred = await provider.run(
      TASK,
      [{ customId: 'a', content: 'the change' }],
      async () => {},
    );

    expect(deferred).toEqual({ token: 'batch_1' });
    expect(created[0]).toMatchObject({
      requests: [
        {
          custom_id: 'a',
          params: {
            model: 'test-model',
            max_tokens: 64,
            system: [
              { type: 'text', text: 'Answer with a colour.', cache_control: { type: 'ephemeral' } },
            ],
            output_config: { effort: 'low', format: { type: 'json_schema', schema: TASK.schema } },
            messages: [{ role: 'user', content: 'the change' }],
          },
        },
      ],
    });

    const collected: AiOutcome[] = [];
    expect(
      await provider.resume('batch_1', async (outcome) => void collected.push(outcome)),
    ).toEqual({ pending: false });
    expect(collected).toEqual([
      { customId: 'a', status: 'ok', value: { colour: 'blue' } },
      { customId: 'b', status: 'failed', reason: 'Batch request errored' },
    ]);
  });
});

/**
 * On Claude Sonnet 5 and Opus 5, omitting `thinking` runs adaptive thinking, and `max_tokens`
 * bounds thinking and response text together. A budget sized for the answer alone truncates it.
 */
describe('token budgets leave room for thinking', () => {
  it('gives both features more than their output needs', () => {
    expect(MAX_TOKENS_PER_CLASSIFICATION).toBeGreaterThanOrEqual(2048);
    // Judging a diff reasons more than picking from a closed taxonomy does.
    expect(MAX_TOKENS_PER_INSIGHT).toBeGreaterThan(MAX_TOKENS_PER_CLASSIFICATION);
  });

  it('sends the budget through to the provider unchanged', async () => {
    let sent: { max_tokens?: number } = {};
    const client = {
      messages: {
        batches: {
          create: async (body: { requests: { params: { max_tokens: number } }[] }) => {
            sent = body.requests[0]!.params;
            return { id: 'batch_1' };
          },
        },
      },
    };

    await new AnthropicProvider('claude-sonnet-5', { client: client as never }).run(
      classificationTask('claude-sonnet-5'),
      [{ customId: 'a', content: 'x' }],
      async () => {},
    );

    expect(sent.max_tokens).toBe(MAX_TOKENS_PER_CLASSIFICATION);
  });
});

describe('effort is sent only where it is accepted', () => {
  async function submittedParams(model: string) {
    const created: { requests: { params: { output_config: { effort?: string } } }[] }[] = [];
    const client = {
      messages: {
        batches: {
          create: async (body: unknown) => {
            created.push(body as never);
            return { id: 'batch_1' };
          },
        },
      },
    };
    await new AnthropicProvider(model, { client: client as never }).run(
      { ...TASK, model, effort: 'low' },
      [{ customId: 'a', content: 'x' }],
      async () => {},
    );
    return created[0]!.requests[0]!.params.output_config;
  }

  it('sends it on a model that supports it', async () => {
    expect(await submittedParams('claude-opus-5')).toMatchObject({ effort: 'low' });
    expect(supportsEffort('claude-opus-5')).toBe(true);
  });

  it('drops it on the Haiku family, which returns a 400 for it', async () => {
    const config = await submittedParams('claude-haiku-4-5');

    expect(config).not.toHaveProperty('effort');
    // The constrained output shape is unaffected — Haiku 4.5 supports structured outputs.
    expect(config).toHaveProperty('format');
    expect(supportsEffort('claude-haiku-4-5')).toBe(false);
    expect(supportsEffort('claude-haiku-4-5-20251001')).toBe(false);
  });
});

describe('starting a run', () => {
  /** A provider that defers, and can be told when its deferred run has finished. */
  class FakeBatchProvider implements AiProvider {
    readonly name = 'fake-batch';
    readonly model = 'test-model';
    readonly dispatch = 'batch' as const;
    submitted: AiRequest[][] = [];
    hasEnded = false;
    constructor(private readonly answers: AiOutcome[] = []) {}
    async run(_task: AiTask, requests: readonly AiRequest[]) {
      this.submitted.push([...requests]);
      return { token: 'batch_1' };
    }
    async resume(_token: string, onItem: (outcome: AiOutcome) => Promise<void>) {
      if (!this.hasEnded) return { pending: true };
      for (const outcome of this.answers) await onItem(outcome);
      return { pending: false };
    }
  }

  it('returns on a batch provider before any result exists, leaving a collect job behind', async () => {
    const workspace = await seedWorkspace(db());
    const provider = new FakeBatchProvider();
    const seen: AiOutcome[] = [];

    const handle = await startRun(db(), workspace.id, provider, {
      feature: 'classification',
      task: TASK,
      requests: [{ customId: 'a', content: 'x' }],
      onResult: async (outcome) => void seen.push(outcome),
      priority: 200,
    });

    expect(handle).toMatchObject({ runId: 'batch_1', state: 'submitted' });
    expect(seen).toEqual([]);
    // One collect job type, whichever feature and whichever provider.
    expect(
      await countJobs(db(), { workspaceId: workspace.id, type: 'workspace.collect_ai_run' }),
    ).toBe(1);
  });

  it('re-enqueues the collect job while the batch is still running', async () => {
    const workspace = await seedWorkspace(db());
    const provider = new FakeBatchProvider();

    const pendingRun = await collectRun(db(), workspace.id, provider, 'batch_1', {
      feature: 'classification',
      onResult: async () => {},
      priority: 200,
    });

    expect(pendingRun).toEqual({ pending: true });
    // Reporting `pending` is not the same as scheduling the next poll. Asserting only the return
    // value is what let the chain die silently in production for every batch ever submitted.
    expect(
      await countJobs(db(), { workspaceId: workspace.id, type: 'workspace.collect_ai_run' }),
    ).toBe(1);
  });

  /**
   * The successor must survive being enqueued *by a job that is itself running*, which is the only
   * way a poll chain is ever extended. A dedupe key the running job already holds collapses its own
   * successor (`ON CONFLICT … state IN ('pending','running') DO NOTHING`), so the chain ran exactly
   * one poll — seconds after submission, when no batch is ready — and stopped, marked succeeded.
   */
  it('extends the poll chain even while the poll enqueueing it is still running', async () => {
    const workspace = await seedWorkspace(db());
    const provider = new FakeBatchProvider();

    /*
     * Poll 0 comes from `startRun` rather than being written here, so its dedupe key is whatever
     * the code under test chooses. Hard-coding the key would make this test agree with itself: the
     * bug is precisely that the successor's key matches its running parent's, and a fixture that
     * supplies the parent key cannot show that.
     */
    await startRun(db(), workspace.id, provider, {
      feature: 'classification',
      task: TASK,
      requests: [{ customId: 'a', content: 'x' }],
      onResult: async () => {},
      priority: 200,
    });
    await db().query(`UPDATE jobs SET state = 'running' WHERE type = 'workspace.collect_ai_run'`);

    const outcome = await collectRun(db(), workspace.id, provider, 'batch_1', {
      feature: 'classification',
      onResult: async () => {},
      priority: 200,
      poll: 0,
    });

    expect(outcome).toEqual({ pending: true });
    expect(
      await countJobs(db(), { workspaceId: workspace.id, type: 'workspace.collect_ai_run' }),
    ).toBe(2);

    // And the collapse the key still exists for: two workers racing the same poll make one job.
    await collectRun(db(), workspace.id, provider, 'batch_1', {
      feature: 'classification',
      onResult: async () => {},
      priority: 200,
      poll: 0,
    });
    expect(
      await countJobs(db(), { workspaceId: workspace.id, type: 'workspace.collect_ai_run' }),
    ).toBe(2);
  });

  it('delivers every result on a sync provider before returning', async () => {
    const workspace = await seedWorkspace(db());
    const gateway = stubGateway(() => ({ content: { colour: 'blue' } }));
    const provider = syncProvider(gateway);
    const seen: AiOutcome[] = [];

    const handle = await startRun(db(), workspace.id, provider, {
      feature: 'classification',
      task: TASK,
      requests: [
        { customId: 'a', content: 'x' },
        { customId: 'b', content: 'y' },
      ],
      onResult: async (outcome) => void seen.push(outcome),
      priority: 200,
    });

    expect(handle.state).toBe('completed');
    expect(seen.map((outcome) => outcome.customId).sort()).toEqual(['a', 'b']);
    // Nothing is left outstanding, so there is nothing to collect later.
    expect(
      await countJobs(db(), { workspaceId: workspace.id, type: 'workspace.collect_ai_run' }),
    ).toBe(0);
  });

  it('keeps results already written when a run dies partway through', async () => {
    const workspace = await seedWorkspace(db());
    const gateway = stubGateway(() => ({ content: { colour: 'blue' } }));
    const provider = syncProvider(gateway, { maxConcurrency: 1 });
    const written: string[] = [];

    await expect(
      startRun(db(), workspace.id, provider, {
        feature: 'classification',
        task: TASK,
        requests: [
          { customId: 'a', content: 'x' },
          { customId: 'b', content: 'y' },
          { customId: 'c', content: 'z' },
        ],
        // The worker process dies on the second item.
        onResult: async (outcome) => {
          if (written.length === 1) throw new Error('worker died');
          written.push(outcome.customId);
        },
        priority: 200,
      }),
    ).rejects.toThrow('worker died');

    // The first result survives; the rest are simply still eligible.
    expect(written).toEqual(['a']);
  });
});

describe('result interpretation', () => {
  it('reports a malformed payload rather than guessing at it', () => {
    expect(parseJsonOutput('a', '{oops')).toEqual({
      customId: 'a',
      status: 'failed',
      reason: 'Model output was not valid JSON',
    });
    expect(parseJsonOutput('a', '"a string"')).toMatchObject({ status: 'failed' });
  });

  it('lets a feature reject a value outside its own set, and never coerces', () => {
    const validate = (raw: unknown) =>
      (raw as { colour?: string }).colour === 'blue'
        ? ({ ok: true, value: 'blue' } as const)
        : ({ ok: false, reason: 'colour outside the fixed set' } as const);

    expect(
      interpretResult({ customId: 'a', status: 'ok', value: { colour: 'blue' } }, validate),
    ).toEqual({ customId: 'a', status: 'ok', value: 'blue' });
    expect(
      interpretResult({ customId: 'a', status: 'ok', value: { colour: 'puce' } }, validate),
    ).toEqual({ customId: 'a', status: 'failed', reason: 'colour outside the fixed set' });
    // A transport failure passes straight through.
    expect(
      interpretResult({ customId: 'a', status: 'failed', reason: 'timeout' }, validate),
    ).toEqual({
      customId: 'a',
      status: 'failed',
      reason: 'timeout',
    });
  });
});

describe('content addressing', () => {
  it('does not depend on the order the caller wrote its fields in', () => {
    expect(contentDigest({ a: 1, b: 2 })).toBe(contentDigest({ b: 2, a: 1 }));
    expect(contentDigest({ a: 1, b: 2 })).not.toBe(contentDigest({ a: 1, b: 3 }));
  });
});

/**
 * design D10: the provider seam is server-side, and the way to guarantee a credential cannot
 * reach a browser is for no client-reachable module to be able to import it.
 */
describe('the AI seam is server-side only', () => {
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((entry) => {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) return sourceFiles(path);
      return path.endsWith('.ts') || path.endsWith('.tsx') ? [path] : [];
    });
  }

  it('exposes no AI configuration to the browser', () => {
    const source = readFileSync('src/config/env.ts', 'utf8');
    const aiVariables = [...source.matchAll(/'(AI_[A-Z_]+)'/g)].map((match) => match[1]!);

    expect(aiVariables.length).toBeGreaterThan(0);
    expect(aiVariables.filter((name) => name.startsWith('NEXT_PUBLIC_'))).toEqual([]);
    expect(source).not.toContain('NEXT_PUBLIC_AI');
  });

  it('is imported only by server modules and job handlers', () => {
    const importers = [...sourceFiles('src'), ...sourceFiles('app')].filter(
      (file) =>
        !file.startsWith(join('src', 'ai')) &&
        /from '[^']*\/ai\/[a-z-]+'/.test(readFileSync(file, 'utf8')),
    );

    // Client components are the thing being excluded; a file carrying 'use client' must never
    // appear here, and neither must the analysis layer the read surfaces are built on.
    for (const file of importers) {
      expect(readFileSync(file, 'utf8')).not.toMatch(/^\s*'use client'/m);
      expect(file.startsWith(join('src', 'analysis'))).toBe(false);
    }
  });

  it('keeps the vendor SDKs behind the seam', () => {
    const importers = sourceFiles('src').filter((file) =>
      /from '(@anthropic-ai\/sdk|ai|@ai-sdk\/[a-z-]+)'/.test(readFileSync(file, 'utf8')),
    );

    // Two adapter files and nothing else. A feature that wanted to reach a model directly would
    // have to appear here first (design D2, D10).
    expect(importers.sort()).toEqual([
      join('src', 'ai', 'anthropic.ts'),
      join('src', 'ai', 'sdk.ts'),
    ]);
  });
});
