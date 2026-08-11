/**
 * How long a dispatched AI run may hold a pull request, expressed as SQL both the write side and
 * the read side can use (design D11).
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
 * Nothing here touches a provider, a credential, or a model. It is a duration and two SQL strings.
 */

/**
 * How long a dispatched run may stay unresolved before its claim is reclaimed.
 *
 * Longer than any synchronous run and longer than a batch's advertised turnaround, because
 * reclaiming early is worse than reclaiming late: a claim released while its run is still alive
 * gets the same pull request dispatched twice and billed twice. 26 hours clears a 24-hour batch
 * window with room for the queue to be behind.
 */
export const RUN_TTL_MS = 26 * 3600_000;

/** The instant before which a claim counts as abandoned. */
export function reclaimBefore(now: Date = new Date()): Date {
  return new Date(now.getTime() - RUN_TTL_MS);
}

/**
 * The eligibility clause that respects claims, for a feature's `listEligible` query.
 *
 * A claim younger than the TTL holds the pull request; an older one has been abandoned by whatever
 * dispatched it and is reclaimed here. `alias` is how the feature's query names its result table.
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
export function unclaimedClause(alias: string, ttlParam: string): string {
  return `(${alias}.dispatched_at IS NULL OR ${alias}.dispatched_at < ${ttlParam})`;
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
export function observedStatus(alias: string, ttlParam: string): string {
  return `CASE WHEN ${unclaimedClause(alias, ttlParam)}
               THEN NULLIF(${alias}.status, 'pending')
               ELSE ${alias}.status END`;
}
