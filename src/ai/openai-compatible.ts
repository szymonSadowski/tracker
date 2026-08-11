/**
 * The OpenAI-compatible sync adapter (design D3, R1).
 *
 * One POST per item to `${baseUrl}/chat/completions`. It is a `fetch` call rather than a second
 * SDK: for a single endpoint with no streaming, no tool use, and no multi-turn conversation, the
 * `openai` package would buy nothing and would put a second vendor SDK into a codebase that has
 * one.
 *
 * The gateway this targets — OpenLLM — has no batch mechanism, so "asynchronous" here is the
 * queue's doing, not the provider's: the caller runs this inside a job and each result is handed
 * back through `onItem` the moment it lands, so a crash mid-chunk loses only what had not
 * finished (spec: "Background work is interrupted").
 */
import 'server-only';
import { parseJsonOutput } from './result';
import {
  DEFAULT_TRANSPORT_BOUNDS,
  type AiOutcome,
  type AiRequest,
  type AiTask,
  type AiProvider,
  type AiTransportBounds,
} from './provider';

interface ChatCompletionResponse {
  choices?: { message?: { content?: string | null } }[];
  /** OpenAI's shape; gateways that implement it report here, and many report nothing at all. */
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/** Statuses worth another attempt. Anything else is a per-item failure, not a retry loop. */
const RETRYABLE_STATUSES = new Set([408, 409, 425, 429, 500, 502, 503, 504]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Exponential backoff with jitter, so a chunk's items do not retry in lockstep. */
function backoffMs(attempt: number): number {
  const base = 500 * 2 ** (attempt - 1);
  return base + Math.floor(Math.random() * base);
}

/**
 * The instruction block, plus the schema rendered into it when the gateway will not accept a
 * `json_schema` response format (R1). Byte-stable per task either way — the branch is chosen once
 * per provider instance, not per request, so the cacheable prefix does not alternate.
 */
function instructionsFor(task: AiTask, mode: 'json_schema' | 'json_object'): string {
  if (mode === 'json_schema') return task.instructionPrefix;
  return (
    `${task.instructionPrefix}\n\n` +
    'Reply with a single JSON object and nothing else. It must validate against this JSON Schema:\n' +
    JSON.stringify(task.schema)
  );
}

export class OpenAiCompatibleProvider implements AiProvider {
  readonly name = 'openai-compatible';

  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly bounds: AiTransportBounds;
  private readonly fetchImpl: typeof fetch;

  /**
   * Which response format this gateway accepts. Starts optimistic and degrades once, on the first
   * rejection, for the life of the provider instance (R1).
   */
  private format: 'json_schema' | 'json_object' = 'json_schema';

  constructor(
    readonly model: string,
    options: {
      baseUrl: string;
      apiKey: string;
      bounds?: Partial<AiTransportBounds>;
      fetchImpl?: typeof fetch;
    },
  ) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.bounds = { ...DEFAULT_TRANSPORT_BOUNDS, ...options.bounds };
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** Exposed for tests and logging; never carries the credential. */
  get responseFormat(): 'json_schema' | 'json_object' {
    return this.format;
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
          const outcome = await this.one(task, request);
          await onItem(outcome);
        }
      },
    );
    await Promise.all(workers);
    // Everything has been delivered: there is nothing to come back for.
    return undefined;
  }

  /**
   * One item, with its retries. Every exit is an `AiOutcome`: a request that cannot be completed
   * is a failure for that item, which leaves the item eligible on a later run, rather than an
   * exception that would abandon the rest of the chunk.
   */
  private async one(task: AiTask, request: AiRequest): Promise<AiOutcome> {
    let lastReason = 'Request failed';

    for (let attempt = 1; attempt <= Math.max(1, this.bounds.maxRetries); attempt++) {
      let response: Response;
      try {
        response = await this.post(task, request);
      } catch (error) {
        // Timeouts and transport errors are transient by nature; the credential is never in the
        // message because we build it ourselves (spec: "A provider error is logged").
        lastReason =
          error instanceof Error && error.name === 'TimeoutError'
            ? `Provider did not respond within ${this.bounds.requestTimeoutMs}ms`
            : 'Provider request could not be completed';
        if (attempt < this.bounds.maxRetries) await sleep(backoffMs(attempt));
        continue;
      }

      if (response.ok) {
        const text = await response.text().catch(() => '');
        return this.readCompletion(request.customId, text);
      }

      const body = await response.text().catch(() => '');

      // R1: a gateway that rejects `json_schema` gets one downgrade to `json_object`, with the
      // schema moved into the instruction block. Validation is unchanged either way.
      if (this.format === 'json_schema' && rejectsJsonSchema(response.status, body)) {
        this.format = 'json_object';
        continue;
      }

      lastReason = `Provider returned ${response.status}`;
      if (RETRYABLE_STATUSES.has(response.status) && attempt < this.bounds.maxRetries) {
        await sleep(backoffMs(attempt));
        continue;
      }
      return { customId: request.customId, status: 'failed', reason: lastReason };
    }

    return { customId: request.customId, status: 'failed', reason: lastReason };
  }

  private post(task: AiTask, request: AiRequest): Promise<Response> {
    const body = {
      model: task.model,
      max_tokens: task.maxTokens,
      messages: [
        { role: 'system', content: instructionsFor(task, this.format) },
        { role: 'user', content: request.content },
      ],
      response_format:
        this.format === 'json_schema'
          ? {
              type: 'json_schema',
              json_schema: { name: task.schemaName, schema: task.schema, strict: true },
            }
          : { type: 'json_object' },
    };

    return this.fetchImpl(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.bounds.requestTimeoutMs),
    });
  }

  private readCompletion(customId: string, text: string): AiOutcome {
    let payload: ChatCompletionResponse;
    try {
      payload = JSON.parse(text) as ChatCompletionResponse;
    } catch {
      return { customId, status: 'failed', reason: 'Provider response was not valid JSON' };
    }
    // Reported where the gateway reports it; absent otherwise, which the ledger reads as "fall
    // back to the estimate" rather than as free (design D11).
    const reported = payload.usage;
    const usage =
      reported && (reported.prompt_tokens !== undefined || reported.completion_tokens !== undefined)
        ? {
            inputTokens: reported.prompt_tokens ?? 0,
            outputTokens: reported.completion_tokens ?? 0,
          }
        : undefined;

    const content = payload.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || content.trim() === '') {
      return { customId, status: 'failed', reason: 'Model returned no text content', usage };
    }
    return parseJsonOutput(customId, content, usage);
  }
}

/**
 * Gateways disagree about how they say "I do not do structured outputs": some 400, some 422, and
 * the useful signal is in the body naming the field.
 */
function rejectsJsonSchema(status: number, body: string): boolean {
  if (status !== 400 && status !== 404 && status !== 422 && status !== 501) return false;
  return /json_schema|response_format|structured output|unsupported/i.test(body);
}
