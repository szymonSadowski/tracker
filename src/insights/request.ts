/**
 * Asking for a pull request to be analyzed (design D12, spec: "Insights are generated on request,
 * never swept").
 *
 * A pull request is analyzed because someone asked for it. This is the whole of what "asking"
 * means: a few checks and an enqueue. **No model is called here**, no diff is fetched here, and
 * nothing in this module blocks on either — D1 is unchanged, and what D12 moved is *selection*, not
 * execution. The caller gets back a queued job and a row that reads pending.
 *
 * Authorization is not here. It is the caller's, established before this is reached, because only
 * the request context can answer "may this person read that repository" (design D10 as amended).
 */
import { providerState } from '../ai/config';
import { admit } from '../ai/ledger';
import { aiDefaults } from '../config/env';
import type { Database } from '../db/driver';
import { enqueue } from '../jobs/queue';
import { insightRequestKey } from '../jobs/requests';
import {
  ESTIMATED_CENTS_PER_INSIGHT,
  INSIGHT_JOB_PRIORITY,
} from './service';
import { isClaimed, listEligible } from './store';

export type InsightRequestOutcome =
  /** A job is queued. The row reads pending until a result lands. */
  | { status: 'queued' }
  /** Already in flight, or already carrying a current insight. Either way: nothing more to spend. */
  | { status: 'in_flight' }
  | { status: 'current' }
  | { status: 'off' }
  | { status: 'unconfigured' }
  | { status: 'over_bound'; reason: string }
  | { status: 'rate_limited'; perHour: number };

/**
 * How many requests this member has made in the last hour.
 *
 * Measured against the queue rather than a table invented for it — the jobs a member's requests
 * created *are* the record of those requests, and the on-demand sync debounce already reads the
 * queue the same way.
 */
async function recentRequests(
  database: Database,
  workspaceId: string,
  requestedBy: string,
): Promise<number> {
  const { rows } = await database.query<{ recent: number }>(
    `SELECT count(*)::int AS recent
       FROM jobs
      WHERE workspace_id = $1
        AND type = 'workspace.generate_insights'
        AND payload->>'requestedBy' = $2
        AND created_at > now() - interval '1 hour'`,
    [workspaceId, requestedBy],
  );
  return rows[0]?.recent ?? 0;
}

export async function requestInsight(
  database: Database,
  options: { workspaceId: string; pullRequestId: string; requestedBy: string },
): Promise<InsightRequestOutcome> {
  const { workspaceId, pullRequestId, requestedBy } = options;

  if (providerState('insights').state !== 'configured') return { status: 'unconfigured' };

  // The claim is what makes the control idempotent. Two clicks, or two people clicking the same
  // row, produce one run: the first writes it and the second finds it (design D11).
  if (await isClaimed(database, workspaceId, pullRequestId)) return { status: 'in_flight' };

  /**
   * The same gate a scheduled run passes, over a set of one (design D11, R6). Asking for one pull
   * request is not a cheaper question than sweeping for many, and it used to be decided by a
   * second copy of the four steps that could drift from the first.
   *
   * `admit` records the pause on the row as well as returning it, so it is visible on the surfaces
   * that report it rather than only to whoever happened to click.
   */
  const admission = await admit(database, 'insights', workspaceId, {
    estimateCentsPerItem: ESTIMATED_CENTS_PER_INSIGHT,
    // The workspace setting is a permission gate, not a start button: off means no control is
    // offered and no request naming a pull request here is honoured (design D12).
    disabledReason: 'off',
    candidates: () => listEligible(database, workspaceId, { pullRequestIds: [pullRequestId], limit: 1 }),
  });
  if (admission.pausedReason === 'off') return { status: 'off' };
  // Not eligible and not claimed means it already carries a current insight — or it is not a pull
  // request of this workspace at all, which the caller's access check has already ruled out.
  if (admission.eligible === 0) return { status: 'current' };
  if (admission.admitted.length === 0) {
    return { status: 'over_bound', reason: admission.pausedReason! };
  }

  // One member cannot loop the control to drain the period bound (design D10 as amended). Checked
  // last, so a refusal here never masks a more informative one — and a refused request enqueues
  // nothing, so it leaves the workspace's remaining bound untouched.
  const perHour = aiDefaults().insightRequestsPerMemberPerHour;
  if ((await recentRequests(database, workspaceId, requestedBy)) >= perHour) {
    return { status: 'rate_limited', perHour };
  }

  const job = await enqueue(database, {
    workspaceId,
    type: 'workspace.generate_insights',
    payload: { pullRequestIds: [pullRequestId], requestedBy },
    // One pending job per pull request: a click while a job for the same row is queued adds
    // nothing, which is the same collapse the claim gives once that job starts. The key is shared
    // with the read model that reports the queued job as an acknowledgement (task 10.2).
    dedupeKey: insightRequestKey(workspaceId, pullRequestId),
    priority: INSIGHT_JOB_PRIORITY,
  });
  return job ? { status: 'queued' } : { status: 'in_flight' };
}
