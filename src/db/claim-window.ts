/**
 * How long a dispatched AI run may hold a pull request, expressed as SQL both the write side and
 * the read side can use (design D11, D14).
 *
 * This lives outside `src/ai/` on purpose. The provider seam is server-only because it carries
 * credentials, and the analysis layer the read surfaces are built on must not be able to import it
 * — a boundary `tests/ai/provider.test.ts` enforces by directory. But *when a claim goes stale* is
 * not provider knowledge. It is a property of how `pr_insights` and `pr_classifications` store an
 * unresolved run, and it is needed in three places: eligibility, idempotency, and display.
 *
 * Putting it here is what lets those three agree. They did not, and the disagreement had a name:
 * eligibility expired a claim after the TTL while the pull request list read the stored status raw,
 * so an abandoned claim showed as `pending` forever — and `pending` renders no control to ask
 * again. The row was eligible in the data and unreachable in the UI. One definition, imported, is
 * the fix; a fourth copy of `dispatched_at < now() - interval` would have been the next bug.
 *
 * Nothing here touches a provider, a credential, or a model. It is two durations and some SQL.
 */

/**
 * Which kind of run set a claim, stored on the claim itself.
 *
 * Not read from the configured provider when a claim is evaluated: a deployment that switches
 * `AI_PROVIDER` while claims are outstanding — an ordinary thing to do since *when a provider
 * answers* became part of its identity — would then judge a live batch claim on the synchronous
 * horizon and dispatch the same pull request twice.
 */
export type DispatchKind = 'sync' | 'batch';

/**
 * How long a *deferred* run's claim may stay unresolved before it is reclaimed.
 *
 * Longer than a batch provider's advertised turnaround, because reclaiming early is worse than
 * reclaiming late: a claim released while its run is still alive gets the same pull request
 * dispatched twice and billed twice. 26 hours clears a 24-hour batch window with room for the queue
 * to be behind.
 */
export const BATCH_RUN_TTL_MS = 26 * 3600_000;

/**
 * The same, for a run that answers in place.
 *
 * Such a run cannot outlive the drain pass that dispatched it, so this only has to cover the pass.
 * The worst case is a full chunk at the transport's own bounds — 25 requests, four at a time, each
 * allowed a 60s timeout across up to four attempts with backoff, so roughly seven waves of five
 * minutes, near enough half an hour. An hour is that with headroom, and it is also comfortably
 * longer than the five minutes after which a vanished worker's *job* is reclaimed, so a re-run of
 * the job still finds the claim its predecessor left and does not dispatch alongside it.
 *
 * The safety argument is the one above, unchanged; the horizons differ rather than being unified
 * downward because each is sized to how long *that* kind of run can still deliver. What it buys is
 * that a synchronous run killed mid-flight frees its pull requests in an hour rather than in a day,
 * and *pending* — which renders no control — is what a member sees for the whole of that wait.
 */
export const SYNC_RUN_TTL_MS = 60 * 60_000;

/** The instant before which a claim of each kind counts as abandoned. */
export interface ClaimHorizons {
  sync: Date;
  batch: Date;
}

export function reclaimBefore(now: Date = new Date()): ClaimHorizons {
  return {
    sync: new Date(now.getTime() - SYNC_RUN_TTL_MS),
    batch: new Date(now.getTime() - BATCH_RUN_TTL_MS),
  };
}

/** The query parameter placeholders holding a {@link ClaimHorizons}, in the caller's own numbering. */
export interface ClaimHorizonParams {
  sync: string;
  batch: string;
}

/**
 * The cutoff that applies to one row, chosen by the kind of run that claimed it.
 *
 * A claim written before the kind was recorded names none, and NULL takes the batch horizon: being
 * released late costs a wait, being released early costs a duplicate dispatch.
 */
export function claimCutoff(alias: string, params: ClaimHorizonParams): string {
  // Cast explicitly: a bare parameter inside a `CASE` gives the planner nothing to infer from, and
  // it settles on `text`, which then has no `<` against a timestamp.
  return `CASE WHEN ${alias}.dispatch_kind = 'sync'
               THEN ${params.sync}::timestamptz ELSE ${params.batch}::timestamptz END`;
}

/**
 * The eligibility clause that respects claims, for a feature's `listEligible` query.
 *
 * A claim younger than its kind's TTL holds the pull request; an older one has been abandoned by
 * whatever dispatched it and is reclaimed here. `alias` is how the feature's query names its result
 * table.
 *
 * **A claim is `dispatched_at`, not `status = 'pending'`.** It used to be both, which quietly made
 * "a run is outstanding" and "there is no result yet" the same fact — and they are not, once a pull
 * request that already has an insight can be asked about again. Writing the claim then had to
 * overwrite the row's status, and overwriting the status meant clearing the score, so re-analysis
 * destroyed the insight it was meant to replace before the model was even called.
 *
 * Resolving a run clears `dispatched_at`, so the timestamp alone answers it: set and fresh means
 * outstanding, whatever the row is currently showing.
 */
export function unclaimedClause(alias: string, params: ClaimHorizonParams): string {
  return `(${alias}.dispatched_at IS NULL OR ${alias}.dispatched_at < ${claimCutoff(alias, params)})`;
}

/**
 * The status a *surface* should read, which is not always the status stored.
 *
 * A claim past its TTL is not in flight, so it is reported as *nothing has been asked* — which is
 * what it is: the run that claimed it is gone, and the next request naming that pull request will
 * pick it up. A delivered status (`insighted`, `classified`, `failed`) is never rewritten; only an
 * unresolved claim is.
 *
 * A row can now be both delivered and claimed — an insight with a re-analysis outstanding. It reads
 * as what it holds, not as pending: the viewer has a real answer on screen, and replacing it with
 * the word *pending* would take that away to report progress they did not ask about.
 */
export function observedStatus(alias: string, params: ClaimHorizonParams): string {
  return `CASE WHEN ${unclaimedClause(alias, params)}
               THEN NULLIF(${alias}.status, 'pending')
               ELSE ${alias}.status END`;
}
