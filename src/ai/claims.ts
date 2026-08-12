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
import { claimCutoff, reclaimBefore as horizonsBefore } from '../db/claim-window';
import type { DispatchKind } from '../db/claim-window';
import type { Queryable } from '../db/driver';
import type { AiFeature } from './provider';

/**
 * When a claim goes stale lives in `db/claim-window`, not here.
 *
 * It is the same rule for the write side, eligibility, and the read surfaces — and the read
 * surfaces are in `src/analysis`, which must not import this module because this module is behind
 * the credential boundary (design D10). There are two horizons, one per dispatch kind, and which
 * applies to a row is stored on the row (design D14).
 */
export {
  claimCutoff,
  observedStatus,
  reclaimBefore,
  unclaimedClause,
  BATCH_RUN_TTL_MS,
  SYNC_RUN_TTL_MS,
  type ClaimHorizonParams,
  type ClaimHorizons,
  type DispatchKind,
} from '../db/claim-window';

interface ClaimTable {
  name: string;
  versionColumn: string;
  /** The status a delivered success carries. A claim never overwrites one; see `claimForRun`. */
  successStatus: string;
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
    successStatus: 'insighted',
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
    successStatus: 'classified',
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
 *
 * **A claim never destroys an answer.** A row that already holds a delivered success keeps it —
 * status, value, and all — and gains only the claim columns, so the pull request goes on showing
 * the insight it has while a re-analysis of it is outstanding. The previous version cleared those
 * columns unconditionally and set `status = 'pending'`, which was harmless while a claim could only
 * ever land on a row with nothing in it, and became data loss the moment a row with an insight
 * could be asked about again: the old answer was gone before the model was called, and a run that
 * then failed or never returned left the pull request with neither the new insight nor the old one.
 *
 * A failed or pending row carries nothing worth keeping, so it is still cleared and re-claimed.
 */
export async function claimForRun(
  db: Queryable,
  feature: AiFeature,
  workspaceId: string,
  runId: string,
  version: string,
  inputs: readonly ClaimInput[],
  /**
   * Which kind of run this is, stored so the claim's expiry horizon describes the run that exists
   * rather than the provider that happens to be configured when the claim is next read (design
   * D14). Comes from the provider being dispatched to, which is the only place that knows.
   */
  dispatch: DispatchKind,
): Promise<void> {
  const table = TABLES[feature];
  // `delivered` is the row as it stands, before this claim touches it.
  const delivered = `${table.name}.status = '${table.successStatus}'`;
  const keep = (column: string, otherwise: string) =>
    `${column} = CASE WHEN ${delivered} THEN ${table.name}.${column} ELSE ${otherwise} END`;
  const resets = [
    keep('status', `'pending'`),
    ...table.clearedOnClaim.map((column) => keep(column, 'NULL')),
    ...table.resetOnClaim.map((reset) => {
      const [column, value] = reset.split('=').map((part) => part.trim());
      return keep(column!, value!);
    }),
  ].join(',\n             ');

  for (const input of inputs) {
    await db.query(
      `INSERT INTO ${table.name}
         (workspace_id, pull_request_id, status, content_hash, ${table.versionColumn}, run_id,
          dispatched_at, dispatch_kind)
       VALUES ($1,$2,'pending',$3,$4,$5, now(), $6)
       ON CONFLICT (workspace_id, pull_request_id) DO UPDATE
         SET ${resets},
             content_hash = EXCLUDED.content_hash,
             ${table.versionColumn} = EXCLUDED.${table.versionColumn},
             run_id = EXCLUDED.run_id,
             dispatched_at = EXCLUDED.dispatched_at,
             dispatch_kind = EXCLUDED.dispatch_kind,
             updated_at = now()
         WHERE ${table.name}.human_corrected = false`,
      [workspaceId, input.pullRequestId, input.contentHash, version, runId, dispatch],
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
  const horizons = horizonsBefore(now);
  const { rows } = await db.query<{ claimed: boolean }>(
    // The timestamp is the claim. A row showing an insight with a re-analysis outstanding is
    // claimed just as firmly as an empty one, and asking again would pay for the same work twice.
    // Which horizon applies is the row's own, so a synchronous run abandoned an hour ago no longer
    // collapses a fresh request into a claim nothing is working on (design D14).
    `SELECT true AS claimed FROM ${TABLES[feature].name} c
      WHERE c.workspace_id = $1 AND c.pull_request_id = $2
        AND c.dispatched_at IS NOT NULL
        AND c.dispatched_at >= ${claimCutoff('c', { sync: '$3', batch: '$4' })}`,
    [workspaceId, pullRequestId, horizons.sync, horizons.batch],
  );
  return rows.length > 0;
}

/**
 * Give back the claims of a run that never reached the provider.
 *
 * A claim expires on its own after the run TTL, which is the right behaviour for a batch that was
 * accepted and then never returned — there is no way to know it is lost until enough time passes.
 * A dispatch that *threw*, though, is known to have delivered nothing right now, and leaving its
 * pull requests behind a day-long claim would turn a brief provider outage into a day of silence.
 *
 * A claim over an empty row is removed rather than reverted: it held nothing, and the pull request
 * returns to eligible, which is where it started. A claim over a row that already carried a
 * delivered answer gives up only the claim — deleting that row would throw away a good insight
 * because the *re*-analysis of it failed to dispatch, which is the opposite of what the caller
 * asked for.
 */
export async function releaseRun(
  db: Queryable,
  feature: AiFeature,
  workspaceId: string,
  runId: string,
): Promise<void> {
  const table = TABLES[feature];
  await db.query(
    `UPDATE ${table.name} SET run_id = NULL, dispatched_at = NULL, updated_at = now()
      WHERE workspace_id = $1 AND run_id = $2 AND status = '${table.successStatus}'`,
    [workspaceId, runId],
  );
  await db.query(
    `DELETE FROM ${table.name}
      WHERE workspace_id = $1 AND run_id = $2 AND status <> '${table.successStatus}'`,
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
    // Keyed on the claim itself, not on the status: a re-analysis claim sits on a row still
    // showing `insighted`, and keying on the status would leave it labelled with a run id the
    // collector never sees.
    `UPDATE ${TABLES[feature].name} SET run_id = $3, updated_at = now()
      WHERE workspace_id = $1 AND run_id = $2 AND dispatched_at IS NOT NULL`,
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
      WHERE workspace_id = $1 AND run_id = $2 AND dispatched_at IS NOT NULL`,
    [workspaceId, runId],
  );
  return rows.map((row) => row.pull_request_id);
}
