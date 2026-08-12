/**
 * The synchronous adapter, over the Vercel AI SDK (design D3, R1 as amended).
 *
 * One `generateObject` call per item: a system block (the feature's byte-stable instruction
 * prefix), a user block (the item's content), and the feature's JSON Schema as the constrained
 * output shape. The result is handed back through `onItem` the moment it lands, so a crash
 * mid-chunk loses only what had not finished (spec: "Background work is interrupted").
 *
 * **Why an SDK here at all.** This used to be a hand-rolled `fetch` to `/chat/completions`, which
 * was the right call while the target was one gateway. It stopped being the right call the moment
 * the deployment wanted to change providers: each provider disagrees about how a constrained output
 * is requested (OpenAI's `response_format`, Anthropic's tool-shaped output config, a gateway's
 * partial imitation of either), and that disagreement is the whole of what this adapter exists to
 * absorb. The SDK already absorbs it, for more providers than this codebase will ever hand-roll.
 * Adding one is now a factory line in `languageModelFor` and a value in `AI_PROVIDER`.
 *
 * Everything above the seam is unchanged: this returns `undefined` from `run`, meaning *every
 * request has been answered*, and implements no `resume`. The batch path (`src/ai/anthropic.ts`,
 * `AI_PROVIDER=anthropic-batch`) is the other kind and stays as it was — half the token price for
 * work nobody is waiting on. A member watching a row is waiting on it, which is what this is for.
 *
 * `import 'server-only'` is the boundary, not a comment (design D10).
 */
import 'server-only';
import { APICallError, generateObject, jsonSchema, NoObjectGeneratedError } from 'ai';
import type { LanguageModel } from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { AiConfig } from '../config/env';
import type { AiProviderName } from './config';
import {
  DEFAULT_TRANSPORT_BOUNDS,
  type AiOutcome,
  type AiRequest,
  type AiTask,
  type AiProvider,
  type AiTransportBounds,
  type AiUsage,
} from './provider';

/**
 * The model object for a configured provider. This is the only place a provider identity becomes a
 * vendor package, and the only thing that has to change to support another one.
 *
 * `fetchImpl` exists for tests: every adapter below routes its HTTP through it, so a test can
 * assert the request shape a provider is actually sent without reaching the network.
 */
export function languageModelFor(
  provider: AiProviderName,
  model: string,
  config: Pick<AiConfig, 'apiKey' | 'baseUrl'>,
  fetchImpl?: typeof fetch,
): LanguageModel {
  const apiKey = config.apiKey!;
  switch (provider) {
    case 'openai':
      return createOpenAI({ apiKey, fetch: fetchImpl })(model);
    case 'anthropic':
      return createAnthropic({ apiKey, fetch: fetchImpl })(model);
    default:
      // Any gateway speaking the OpenAI wire format: OpenLLM, OpenRouter, vLLM, a self-hosted
      // proxy. The base URL is required for exactly this identity, which `assertCoherent` enforces.
      return gatewayModel(model, config.baseUrl!, apiKey, fetchImpl);
  }
}

function gatewayModel(
  model: string,
  baseURL: string,
  apiKey: string,
  fetchImpl?: typeof fetch,
): LanguageModel {
  return createOpenAICompatible({
    name: 'openai-compatible',
    baseURL: baseURL.replace(/\/+$/, ''),
    apiKey,
    fetch: fetchImpl,
  })(model);
}

/**
 * Whether the schema has to travel in the instruction block instead of the request's own
 * structured-output field (design R1).
 *
 * A first-party provider is told the schema natively — OpenAI as a strict `json_schema` on the
 * Responses call, Anthropic as a tool shape — and the SDK does that mapping. An arbitrary gateway
 * gets `response_format: {type: 'json_object'}` and **nothing else**: the SDK cannot assume a
 * gateway implements strict schemas, so it asks only for "some JSON" and the schema is dropped on
 * the floor. A model asked for JSON with no shape invents one, which arrives here as a
 * non-conforming failure per item and looks exactly like a bad model.
 *
 * So for a gateway the schema is rendered into the instruction block, which is where it lived in
 * the fetch adapter this replaced. Byte-stable per task either way: the branch is decided by the
 * provider identity, not per request, so the cacheable prefix does not alternate.
 */
function needsSchemaInPrompt(provider: AiProviderName): boolean {
  return provider === 'openai-compatible';
}

export class SdkProvider implements AiProvider {
  /**
   * Every identity through this adapter answers inside the call, so a claim it sets cannot outlive
   * the drain pass that made it (design D14).
   */
  readonly dispatch = 'sync' as const;

  private readonly bounds: AiTransportBounds;

  constructor(
    readonly name: AiProviderName,
    readonly model: string,
    private readonly languageModel: LanguageModel,
    bounds?: Partial<AiTransportBounds>,
  ) {
    this.bounds = { ...DEFAULT_TRANSPORT_BOUNDS, ...bounds };
  }

  async run(
    task: AiTask,
    requests: readonly AiRequest[],
    onItem: (outcome: AiOutcome) => Promise<void>,
  ): Promise<undefined> {
    // A shared cursor over the request list is the whole of the concurrency control: at most
    // `maxConcurrency` requests are in flight, and each worker takes the next item when it frees
    // up rather than working a fixed slice.
    let next = 0;
    const workers = Array.from(
      { length: Math.max(1, Math.min(this.bounds.maxConcurrency, requests.length)) },
      async () => {
        for (;;) {
          const index = next++;
          const request = requests[index];
          if (!request) return;
          await onItem(await this.one(task, request));
        }
      },
    );
    await Promise.all(workers);
    // Everything has been delivered: there is nothing to come back for.
    return undefined;
  }

  /**
   * One item. Every exit is an `AiOutcome`: a request that cannot be completed is a failure for
   * that item — which leaves the item eligible on a later run — rather than an exception that would
   * abandon the rest of the chunk.
   */
  private async one(task: AiTask, request: AiRequest): Promise<AiOutcome> {
    try {
      const result = await generateObject({
        model: this.languageModel,
        schema: jsonSchema(task.schema),
        schemaName: task.schemaName,
        system: this.systemFor(task),
        prompt: request.content,
        maxOutputTokens: task.maxTokens,
        // The SDK counts retries *after* the first attempt; the configured bound counts attempts.
        maxRetries: Math.max(0, this.bounds.maxRetries - 1),
        abortSignal: AbortSignal.timeout(this.bounds.requestTimeoutMs),
      });
      return {
        customId: request.customId,
        status: 'ok',
        value: result.object,
        usage: usageOf(result.usage),
      };
    } catch (error) {
      return {
        customId: request.customId,
        status: 'failed',
        reason: this.reasonFor(error),
        // A failure that reached the model still consumed tokens, and still costs (design D11).
        usage: NoObjectGeneratedError.isInstance(error) ? usageOf(error.usage) : undefined,
      };
    }
  }

  /** The instruction block, carrying the schema where the transport will not (design R1). */
  private systemFor(task: AiTask): string {
    if (!needsSchemaInPrompt(this.name)) return task.instructionPrefix;
    return (
      `${task.instructionPrefix}\n\n` +
      'Reply with a single JSON object and nothing else. It must validate against this JSON Schema:\n' +
      JSON.stringify(task.schema)
    );
  }

  /**
   * What went wrong, in words an owner can read on the row that failed.
   *
   * Built from the error's *kind*, never from a provider's response body: a body can carry an echo
   * of the request, and the request carries diff content (spec: "Credentials are handled safely",
   * design R8). The status code is the useful part and is safe to name.
   */
  private reasonFor(error: unknown): string {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      return `Provider did not respond within ${this.bounds.requestTimeoutMs}ms`;
    }
    if (NoObjectGeneratedError.isInstance(error)) {
      // The model answered; the answer was not the shape the feature asked for. Never coerced
      // (spec: "A response does not conform").
      return 'Model returned no output matching the required shape';
    }
    if (APICallError.isInstance(error)) {
      return error.statusCode
        ? `Provider returned ${error.statusCode}`
        : 'Provider request could not be completed';
    }
    return 'Provider request could not be completed';
  }
}

/**
 * Reported where the provider reports it, absent otherwise — which the ledger reads as "fall back
 * to the estimate" rather than as free (design D11).
 */
function usageOf(
  usage: { inputTokens?: number; outputTokens?: number } | undefined,
): AiUsage | undefined {
  if (!usage) return undefined;
  if (usage.inputTokens === undefined && usage.outputTokens === undefined) return undefined;
  return { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 };
}
