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
import type { DispatchKind } from '../db/claim-window';

export type { DispatchKind };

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
 * A run the provider has accepted but not yet answered.
 *
 * This is the whole of what a batch mechanism needs above the seam, and the reason there is one
 * provider interface here rather than two. There used to be a `BatchAiProvider` and a
 * `SyncAiProvider` on either side of a `kind` discriminant, and the batch half dragged a second
 * control flow through every layer above it: two collect job types, two collect handlers, two
 * collect entry points per feature, and a `kind` branch in the middle of the run module.
 *
 * A provider that answers in place returns nothing. A provider that batches returns a token, and
 * everything above simply asks it again later with that token — one path, one job type, one
 * handler, whichever kind of provider is configured.
 */
export interface DeferredRun {
  /** Opaque to every caller. The provider's own name for the work it accepted. */
  token: string;
}

export interface AiProvider {
  readonly name: string;
  readonly model: string;
  /**
   * Whether this provider answers in place or accepts work and answers later.
   *
   * Above the seam this is invisible to *what is asked* and to *what comes back* — the point of
   * the interface. It is not invisible to how long a claim on a pull request may be held: a run
   * that cannot outlive the pass that dispatched it is abandoned in minutes, and one that a
   * provider is holding for a day is not (design D14). It is recorded on the claim rather than
   * inferred later, so a deployment that changes provider mid-flight cannot mis-age a live run.
   */
  readonly dispatch: DispatchKind;
  /**
   * Work these requests, reporting each result through `onItem` as it lands — so a crash mid-chunk
   * loses only the items that had not completed (spec: "Background work is interrupted").
   *
   * Returns `undefined` once every request has been through `onItem`, or a {@link DeferredRun} when
   * the provider has accepted the work and will answer later. A provider that defers must
   * implement {@link AiProvider.resume}.
   */
  run(
    task: AiTask,
    requests: readonly AiRequest[],
    onItem: (outcome: AiOutcome) => Promise<void>,
  ): Promise<DeferredRun | undefined>;
  /**
   * Deliver a deferred run's results, if it has finished. `pending` means it has not, and the
   * caller will ask again — the polling interval is the caller's business, not the provider's.
   */
  resume?(
    token: string,
    onItem: (outcome: AiOutcome) => Promise<void>,
  ): Promise<{ pending: boolean }>;
}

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
