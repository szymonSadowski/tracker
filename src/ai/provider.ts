/**
 * The provider seam every AI feature sits on (design D2, D10).
 *
 * A feature describes *what it wants asked* — a byte-stable instruction block, a constrained
 * output shape, and one content string per item — and gets back, per item, either a structured
 * value or a named failure. Whether the provider fulfils that synchronously or through a batch
 * mechanism is absorbed below this interface and is invisible above it (spec: ai-provider
 * "Provider differences are invisible above the provider boundary").
 *
 * `import 'server-only'` is the boundary, not a comment: an accidental import from a client
 * component becomes a build failure rather than a leaked credential (design D10).
 */
import 'server-only';

/**
 * What a feature asks. Everything here is fixed per feature, not per item — which is what makes
 * `instructionPrefix` cacheable and what keeps per-item cost to the content string alone.
 */
export interface AiTask {
  /** Byte-stable across every request. Carries the cache breakpoint. Never interpolate into it. */
  instructionPrefix: string;
  /** JSON Schema for the constrained output. */
  schema: { [key: string]: unknown };
  schemaName: string;
  maxTokens: number;
  model: string;
  effort?: 'low' | 'medium';
}

export interface AiRequest {
  /** Stable per-item identifier. Results arrive in any order and are matched back by this. */
  customId: string;
  content: string;
}

/**
 * What the provider says a request consumed. Absent where the provider reports nothing, which is
 * a real state and not zero — the ledger falls back to its estimate there rather than recording a
 * delivered result as free (design D11).
 */
export interface AiUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface AiSuccess {
  customId: string;
  status: 'ok';
  /** The parsed model output. Validating it against the feature's own set is the feature's job. */
  value: unknown;
  usage?: AiUsage;
}

export interface AiFailure {
  customId: string;
  status: 'failed';
  reason: string;
  /** A failure that reached the model still consumed tokens, and still costs. */
  usage?: AiUsage;
}

export type AiOutcome = AiSuccess | AiFailure;

/** Which feature a provider was resolved for; selects the per-feature model override. */
export type AiFeature = 'classification' | 'insights';

/**
 * A provider that fulfils work as a batch — submit, wait, drain. Anthropic Message Batches are
 * half price and both features are latency-insensitive, so this shape is worth keeping.
 */
export interface BatchAiProvider {
  readonly kind: 'batch';
  readonly name: string;
  readonly model: string;
  submit(task: AiTask, requests: readonly AiRequest[]): Promise<{ batchId: string }>;
  /** True once the batch has finished processing. */
  ended(batchId: string): Promise<boolean>;
  results(batchId: string): Promise<AiOutcome[]>;
}

/**
 * A provider with no batch mechanism. It still never blocks a request path: the caller runs it
 * inside a queued job, and `run` reports each item through `onItem` as it lands so a crash
 * mid-chunk loses only the items that had not completed (spec: "Background work is interrupted").
 */
export interface SyncAiProvider {
  readonly kind: 'sync';
  readonly name: string;
  readonly model: string;
  run(
    task: AiTask,
    requests: readonly AiRequest[],
    onItem: (outcome: AiOutcome) => Promise<void>,
  ): Promise<void>;
}

export type AiProvider = BatchAiProvider | SyncAiProvider;

/** Bounds on the synchronous path, from configuration (design D4). */
export interface AiTransportBounds {
  requestTimeoutMs: number;
  maxConcurrency: number;
  maxRetries: number;
}

export const DEFAULT_TRANSPORT_BOUNDS: AiTransportBounds = {
  requestTimeoutMs: 60_000,
  maxConcurrency: 4,
  maxRetries: 3,
};
