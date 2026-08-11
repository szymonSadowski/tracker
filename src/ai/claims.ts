/**
 * The run lifecycle both AI features share: claim → dispatch → resolve, or reclaim (design D11).
 *
 * A run is not instantaneous. On a provider that batches, minutes or hours pass between submitting
 * requests and collecting answers, and during that window the pull requests the run covers are
 * neither finished nor untouched. Without somewhere to say so they read as eligible, and the next
 * scheduled pass submits them a second time — which is exactly what happened: a first real run
 * produced no results and consumed most of a spend bound.
 *
 * Insights were given a claim to fix it. Classification was not, and carried the same defect
 * unfixed, plus a worse one on the collecting side: it rebuilt its input map from a *fresh*
 * eligibility query, so a result whose pull request had since changed was paid for and then
 * dropped — recorded as neither classified nor failed. That is what having the lifecycle in one
 * feature rather than below both cost.
 *
 * So it lives here, over both tables:
 *
 *   - **A claim is not a result.** It carries no value, so each table's "a success has a value"
 *     invariant is untouched, and a corrected row is never claimed at all.
 *   - **A claim expires.** A batch that never returns must not strand its pull requests
 *     permanently; degrading to absence is what both features promise.
 *   - **A delivered result always lands somewhere.** Against its input if the caller still holds
 *     one, and against the claim otherwise — never on the floor.
 */
import 'server-only';
import type { Queryable } from '../db/driver';
import type { AiFeature } from './provider';

/**
 * How long a dispatched run may stay unresolved before its claim is reclaimed.
 *
 * Sized for the batch path: Anthropic Message Batches are documented to complete within 24 hours,
 * so anything older than that has not been collected and is not going to be.
 */
export const RUN_TTL_MS = 26 * 3600_000;

interface ClaimTable {
  name: string;
  versionColumn: string;
  /** Set to NULL when a claim replaces an earlier result, so a stale value cannot be read. */
  clearedOnClaim: readonly string[];
  /** Non-null resets, as `column = literal`. */
  resetOnClaim: readonly string[];
}

/** The two tables. Names come from this map and nowhere else — no caller input reaches SQL. */
const TABLES: Record<AiFeature, ClaimTable> = {
  insights: {
    name: 'pr_insights',
    versionColumn: 'insight_version',
    clearedOnClaim: [
      'complexity_score',
      'complexity_band',
      'description',
      'score_rationale',
      'failure_reason',
    ],
    resetOnClaim: ['diff_truncated = false'],
  },
  classification: {
    name: 'pr_classifications',
    versionColumn: 'classification_version',
    clearedOnClaim: ['work_type', 'confidence', 'rationale', 'failure_reason'],
    resetOnClaim: [],
  },
};

export interface ClaimInput {
  pullRequestId: string;
  /** The hash of the content this run was built from, written at dispatch. */
  contentHash: string;
}

/**
 * Claim these pull requests for a run, in the transaction that dispatches it.
 *
 * Two things become true: the feature's eligibility query will not select them again while the run
 * is outstanding, and a second request for the same row finds the claim and costs nothing.
 */
export async function claimForRun(
  db: Queryable,
  feature: AiFeature,
  workspaceId: string,
  runId: string,
  version: string,
  inputs: readonly ClaimInput[],
): Promise<void> {
  const table = TABLES[feature];
  const cleared = table.clearedOnClaim.map((column) => `${column} = NULL`);
  const resets = [...cleared, ...table.resetOnClaim].join(',\n             ');

  for (const input of inputs) {
    await db.query(
      `INSERT INTO ${table.name}
         (workspace_id, pull_request_id, status, content_hash, ${table.versionColumn}, run_id,
          dispatched_at)
       VALUES ($1,$2,'pending',$3,$4,$5, now())
       ON CONFLICT (workspace_id, pull_request_id) DO UPDATE
         SET status = 'pending',
             ${resets},
             content_hash = EXCLUDED.content_hash,
             ${table.versionColumn} = EXCLUDED.${table.versionColumn},
             run_id = EXCLUDED.run_id,
             dispatched_at = EXCLUDED.dispatched_at,
             updated_at = now()
         WHERE ${table.name}.human_corrected = false`,
      [workspaceId, input.pullRequestId, input.contentHash, version, runId],
    );
  }
}

/** Whether a run is currently outstanding for this pull request — what makes a request idempotent. */
export async function isClaimed(
  db: Queryable,
  feature: AiFeature,
  workspaceId: string,
  pullRequestId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const { rows } = await db.query<{ claimed: boolean }>(
    `SELECT true AS claimed FROM ${TABLES[feature].name}
      WHERE workspace_id = $1 AND pull_request_id = $2 AND status = 'pending'
        AND dispatched_at IS NOT NULL AND dispatched_at >= $3`,
    [workspaceId, pullRequestId, new Date(now.getTime() - RUN_TTL_MS)],
  );
  return rows.length > 0;
}

/**
 * The eligibility clause that respects claims, for a feature's `listEligible` query.
 *
 * A claim younger than the TTL holds the pull request; an older one has been abandoned by whatever
 * dispatched it and is reclaimed here. `alias` is how the feature's query names its result table.
 */
export function unclaimedClause(alias: string, ttlParam: string): string {
  return `(${alias}.status IS DISTINCT FROM 'pending'
             OR ${alias}.dispatched_at IS NULL
             OR ${alias}.dispatched_at < ${ttlParam})`;
}

/** The instant before which a claim counts as abandoned. */
export function reclaimBefore(now: Date = new Date()): Date {
  return new Date(now.getTime() - RUN_TTL_MS);
}

/**
 * Give back the claims of a run that never reached the provider.
 *
 * A claim expires on its own after the run TTL, which is the right behaviour for a batch that was
 * accepted and then never returned — there is no way to know it is lost until enough time passes.
 * A dispatch that *threw*, though, is known to have delivered nothing right now, and leaving its
 * pull requests behind a day-long claim would turn a brief provider outage into a day of silence.
 *
 * The claim row is removed rather than reverted: it overwrote whatever was there, and there is
 * nothing to revert to. The pull request returns to eligible, which is where it started.
 */
export async function releaseRun(
  db: Queryable,
  feature: AiFeature,
  workspaceId: string,
  runId: string,
): Promise<void> {
  await db.query(
    `DELETE FROM ${TABLES[feature].name}
      WHERE workspace_id = $1 AND run_id = $2 AND status = 'pending'`,
    [workspaceId, runId],
  );
}

/**
 * Rename a run's claims once the provider has named the run itself.
 *
 * A claim is written before dispatch — that is the point of it — so it is labelled with an id
 * chosen locally. A batching provider then returns *its* id, and the collecting job is given only
 * that. Relabelling is what lets the collector find the claims its own dispatch made; without it
 * the two halves of a batch run share no key at all.
 */
export async function relabelRun(
  db: Queryable,
  feature: AiFeature,
  workspaceId: string,
  fromRunId: string,
  toRunId: string,
): Promise<void> {
  if (fromRunId === toRunId) return;
  await db.query(
    `UPDATE ${TABLES[feature].name} SET run_id = $3, updated_at = now()
      WHERE workspace_id = $1 AND run_id = $2 AND status = 'pending'`,
    [workspaceId, fromRunId, toRunId],
  );
}

/**
 * The pull requests a run claimed, so a collecting pass works from what was actually dispatched
 * rather than from what happens to be eligible when it runs.
 */
export async function claimedByRun(
  db: Queryable,
  feature: AiFeature,
  workspaceId: string,
  runId: string,
): Promise<string[]> {
  const { rows } = await db.query<{ pull_request_id: string }>(
    `SELECT pull_request_id FROM ${TABLES[feature].name}
      WHERE workspace_id = $1 AND run_id = $2 AND status = 'pending'`,
    [workspaceId, runId],
  );
  return rows.map((row) => row.pull_request_id);
}
