/**
 * A request that has been made and not yet dispatched (design D12, task 10.2).
 *
 * Under a request-driven trigger there are two ways a pull request can have a run outstanding, and
 * they live in different tables. Once a run has been dispatched, `pr_insights.dispatched_at` holds
 * the claim and `src/db/claim-window.ts` says how to read it. Before that — between the click and
 * the moment a worker picks the job up — the only record is the queued job itself.
 *
 * That gap is not small. The click enqueues and returns (design D1: nothing here waits on a model),
 * and this deployment's drain runs on a cadence measured in tens of minutes. A read model that
 * knows only about claims therefore shows *nothing has been asked* for as long as it takes the
 * queue to move, on the row where somebody just asked — and offers the control again, inviting the
 * second click that the dedupe key silently discards.
 *
 * **The queue is the record of the request.** No new column and no new status: a request is
 * acknowledged exactly as long as a job owes an answer for it, which is precisely how long the work
 * is real. If the job is dropped after its final attempt, the acknowledgement lapses with it and the
 * control comes back — the correct outcome, arrived at without a second expiry rule to keep in step
 * with the first. `src/insights/request.ts` already reads the queue this way to rate-limit a member;
 * this is the same fact answered for a pull request instead of a person.
 *
 * These are SQL fragments and a key format, and nothing else — no provider, no credential. The read
 * side may import this; it may not import `src/ai/*` (the boundary `tests/ai/provider.test.ts`
 * enforces by directory).
 */

/** The job type a request enqueues. Named here so the read side cannot drift from the write side. */
const REQUEST_JOB_TYPE = 'workspace.generate_insights';

/** The states in which a queued job still owes an answer. Anything else has finished or been given up on. */
const OUTSTANDING_STATES = `('pending', 'running')`;

/**
 * The dedupe key for a request naming one pull request.
 *
 * One outstanding job per pull request: a second click while the first is queued collapses into it
 * (`enqueue` returns nothing) and costs nothing, which is the same collapse the claim provides once
 * the job starts.
 */
export function insightRequestKey(workspaceId: string, pullRequestId: string): string {
  return `insights:${workspaceId}:${pullRequestId}`;
}

/**
 * Whether a queued job names this pull request, as a SQL predicate over the caller's columns.
 *
 * Matched on the payload rather than the dedupe key because the payload is what a job is *for*: a
 * chunked run enqueues its successor under a key naming the run, while still carrying the pull
 * requests that pass has not reached. Those are outstanding too, and a member looking at one of
 * those rows should see so.
 */
export function outstandingRequestClause(
  workspaceColumn: string,
  pullRequestColumn: string,
): string {
  return `EXISTS (SELECT 1 FROM jobs j
                   WHERE j.workspace_id = ${workspaceColumn}
                     AND j.type = '${REQUEST_JOB_TYPE}'
                     AND j.state IN ${OUTSTANDING_STATES}
                     AND jsonb_exists(COALESCE(j.payload->'pullRequestIds', '[]'::jsonb),
                                      ${pullRequestColumn}::text))`;
}

/**
 * The pull requests named by outstanding jobs, one row per id, for counting them alongside claims.
 * `workspaceParam` is a bound parameter or the `:workspace` marker.
 */
export function outstandingRequestIds(workspaceParam: string): string {
  return `SELECT requested.value AS pull_request_id
            FROM jobs j
            CROSS JOIN LATERAL jsonb_array_elements_text(
                   COALESCE(j.payload->'pullRequestIds', '[]'::jsonb)) AS requested(value)
           WHERE j.workspace_id = ${workspaceParam}
             AND j.type = '${REQUEST_JOB_TYPE}'
             AND j.state IN ${OUTSTANDING_STATES}`;
}
