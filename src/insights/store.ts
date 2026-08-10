/**
 * Insight persistence: eligibility, results, owner corrections, and the per-workspace settings
 * that bound the work (spec: pr-insights).
 *
 * Nothing here touches a deterministic metric. `pr_insights` is its own table precisely so that
 * dropping it, disabling it, or failing to write it leaves every latency, throughput, churn, and
 * size number — and every classification ratio — exactly as it was.
 */
import type { Queryable } from '../db/driver';
import { providerState, type ProviderState } from '../ai/config';
import { periodElapsed } from '../ai/spend';
import { aiDefaults } from '../config/env';
import {
  bandForScore,
  insightContentHash,
  insightVersion,
  type ComplexityBand,
  type InsightInput,
} from './model';

export interface InsightSettings {
  enabled: boolean;
  /**
   * A per-workspace bound, if the row carries one. **Not consulted for enforcement.** No surface
   * can set it — the settings page offers owners on and off, nothing else — so a value here can
   * only be a leftover from when one could, and a leftover too low to run pauses every pass
   * forever with no way for an owner to see or raise it.
   */
  spendBoundCents: number | null;
  /**
   * The bound that applies: `AI_INSIGHT_SPEND_BOUND_CENTS`, always. Derived on read and never
   * written back, so changing the deployment value takes effect everywhere at once.
   */
  effectiveSpendBoundCents: number;
  spendConsumedCents: number;
  spendPeriodStart: Date;
  pausedReason: string | null;
}

export const DEFAULT_INSIGHT_SETTINGS: InsightSettings = {
  // Off by default, and more consequentially so than classification: enabling this is what starts
  // sending diff content to the configured provider (design R8).
  enabled: false,
  spendBoundCents: null,
  effectiveSpendBoundCents: 0,
  spendConsumedCents: 0,
  spendPeriodStart: new Date(0),
  pausedReason: null,
};

export async function loadInsightSettings(
  db: Queryable,
  workspaceId: string,
): Promise<InsightSettings> {
  const { rows } = await db.query<{
    enabled: boolean;
    spend_bound_cents: number | null;
    spend_consumed_cents: number;
    spend_period_start: Date;
    paused_reason: string | null;
  }>(
    `SELECT enabled, spend_bound_cents, spend_consumed_cents, spend_period_start, paused_reason
       FROM workspace_insight_settings WHERE workspace_id = $1`,
    [workspaceId],
  );
  const deploymentBound = aiDefaults().insightSpendBoundCents;
  const row = rows[0];
  if (!row) {
    return { ...DEFAULT_INSIGHT_SETTINGS, effectiveSpendBoundCents: deploymentBound };
  }
  return {
    enabled: row.enabled,
    spendBoundCents: row.spend_bound_cents,
    effectiveSpendBoundCents: deploymentBound,
    spendConsumedCents: row.spend_consumed_cents,
    spendPeriodStart: row.spend_period_start,
    pausedReason: row.paused_reason,
  };
}

/**
 * Start a new spend period when the last one has elapsed (spec: "A spend period elapses").
 *
 * Without this the bound is a lifetime bound: `spend_period_start` was written and read but never
 * compared to now, so a workspace that once reached its bound stayed paused with no way back
 * (design D11). Called before the gate, so a new period unpauses a workspace rather than waiting
 * for someone to notice.
 */
export async function rollSpendPeriod(
  db: Queryable,
  workspaceId: string,
  now: Date = new Date(),
): Promise<InsightSettings> {
  const settings = await loadInsightSettings(db, workspaceId);
  if (!periodElapsed(settings.spendPeriodStart, now)) return settings;
  return saveInsightSettings(db, workspaceId, {
    spendConsumedCents: 0,
    spendPeriodStart: now,
    // A pause the previous period's bound caused does not survive it. A pause for another reason
    // is re-established by the next pass that hits it.
    pausedReason: null,
  });
}

/**
 * Charge the ledger for work the provider delivered (design D11).
 *
 * An increment rather than a write of a computed total, because results land concurrently and
 * from more than one pass: read-modify-write here would lose charges. Consumption is only ever
 * moved by a delivered result — a dispatch that never returns costs nothing, which is correct,
 * because it also produced nothing.
 */
export async function chargeInsightSpend(
  db: Queryable,
  workspaceId: string,
  cents: number,
): Promise<void> {
  if (cents <= 0) return;
  await db.query(
    `INSERT INTO workspace_insight_settings (workspace_id, spend_consumed_cents)
     VALUES ($1, $2)
     ON CONFLICT (workspace_id) DO UPDATE
       SET spend_consumed_cents = workspace_insight_settings.spend_consumed_cents + $2,
           updated_at = now()`,
    [workspaceId, Math.round(cents)],
  );
}

export async function saveInsightSettings(
  db: Queryable,
  workspaceId: string,
  settings: Partial<InsightSettings>,
): Promise<InsightSettings> {
  const merged = { ...(await loadInsightSettings(db, workspaceId)), ...settings };
  // The derived bound is recomputed on every read and never persisted.
  merged.effectiveSpendBoundCents = aiDefaults().insightSpendBoundCents;
  await db.query(
    `INSERT INTO workspace_insight_settings
       (workspace_id, enabled, spend_bound_cents, spend_consumed_cents, spend_period_start,
        paused_reason)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (workspace_id) DO UPDATE
       SET enabled = EXCLUDED.enabled,
           spend_bound_cents = EXCLUDED.spend_bound_cents,
           spend_consumed_cents = EXCLUDED.spend_consumed_cents,
           spend_period_start = EXCLUDED.spend_period_start,
           paused_reason = EXCLUDED.paused_reason,
           updated_at = now()`,
    [
      workspaceId,
      merged.enabled,
      merged.spendBoundCents,
      merged.spendConsumedCents,
      merged.spendPeriodStart,
      merged.pausedReason,
    ],
  );
  return merged;
}

/**
 * How long a dispatched run may stay unresolved before its claim is reclaimed.
 *
 * Sized for the batch path: Anthropic Message Batches are documented to complete within 24 hours,
 * so anything older than that has not been collected and is not going to be. A batch that never
 * returns must not strand its pull requests permanently — degrading to absence is what the feature
 * promises (design D11).
 */
export const INSIGHT_RUN_TTL_MS = 26 * 3600_000;

/**
 * Pull requests eligible for an insight: those whose insight inputs changed, or whose revision is
 * stale, excluding any an owner has corrected by hand and any with a run already in flight.
 *
 * The whole query runs over stored data. **No diff is fetched to decide this** — that is the
 * point of hashing the commit oids rather than the diff itself (spec: "Staleness is determined
 * without retrieving the diff").
 *
 * Eligibility is not "has no insight": a `pending` row is a claim that a run has been dispatched,
 * and while it holds, the pull request is not selected again. Before that claim existed the same
 * pull requests were re-fetched and re-submitted on every pass between a batch's submission and
 * its collection (design D11).
 */
export async function listEligible(
  db: Queryable,
  workspaceId: string,
  options: {
    limit?: number;
    repositoryId?: string;
    /** The pull requests someone asked about. Absent means "any" — used by re-run passes. */
    pullRequestIds?: readonly string[];
    now?: Date;
  } = {},
): Promise<InsightInput[]> {
  const now = options.now ?? new Date();
  const claimCutoff = new Date(now.getTime() - INSIGHT_RUN_TTL_MS);
  const requested = options.pullRequestIds ? [...options.pullRequestIds] : null;
  if (requested !== null && requested.length === 0) return [];

  const { rows } = await db.query<{
    id: string;
    repository_id: string;
    number: number;
    owner_login: string;
    name: string;
    title: string;
    body: string | null;
    commit_messages: string[] | null;
    changed_paths: string[] | null;
    commit_oids: string[] | null;
    stored_hash: string | null;
    stored_version: string | null;
    stored_status: string | null;
    dispatched_at: Date | null;
  }>(
    `SELECT pr.id, pr.repository_id, pr.number, r.owner_login, r.name, pr.title, pr.body,
            ARRAY(SELECT c.message_headline FROM pr_commits c
                   WHERE c.pull_request_id = pr.id AND c.message_headline IS NOT NULL
                   ORDER BY c.committed_at) AS commit_messages,
            ARRAY(SELECT f.path FROM pr_files f
                   WHERE f.pull_request_id = pr.id ORDER BY f.path) AS changed_paths,
            ARRAY(SELECT c.oid FROM pr_commits c
                   WHERE c.pull_request_id = pr.id AND c.oid IS NOT NULL
                   ORDER BY c.oid) AS commit_oids,
            i.content_hash AS stored_hash, i.insight_version AS stored_version,
            i.status AS stored_status, i.dispatched_at
       FROM pull_requests pr
       JOIN repositories r ON r.id = pr.repository_id
       LEFT JOIN pr_insights i
         ON i.workspace_id = pr.workspace_id AND i.pull_request_id = pr.id
      WHERE pr.workspace_id = $1
        AND ($2::uuid IS NULL OR pr.repository_id = $2)
        AND ($4::uuid[] IS NULL OR pr.id = ANY($4::uuid[]))
        AND COALESCE(i.human_corrected, false) = false
        -- A claim younger than the run TTL holds the pull request; an older one has been
        -- abandoned by whatever dispatched it and is reclaimed here.
        AND (i.status IS DISTINCT FROM 'pending'
             OR i.dispatched_at IS NULL
             OR i.dispatched_at < $5)
      ORDER BY COALESCE(pr.merged_at, pr.opened_at) DESC
      LIMIT $3`,
    [
      workspaceId,
      options.repositoryId ?? null,
      options.limit ?? 100,
      requested,
      claimCutoff,
    ],
  );

  const version = insightVersion();
  return rows
    .map((row) => ({
      input: {
        pullRequestId: row.id,
        repositoryId: row.repository_id,
        owner: row.owner_login,
        repo: row.name,
        number: row.number,
        title: row.title,
        body: row.body,
        commitMessages: row.commit_messages ?? [],
        changedPaths: row.changed_paths ?? [],
        commitOids: row.commit_oids ?? [],
      } satisfies InsightInput,
      storedHash: row.stored_hash,
      storedVersion: row.stored_version,
      // A claim the query let through is one the TTL expired. Its hash is current — it was written
      // at dispatch — so the content comparison below would drop it and it would never be
      // reclaimed. Being abandoned is itself the reason it is eligible.
      reclaimed: row.stored_status === 'pending',
    }))
    .filter(
      ({ input, storedHash, storedVersion, reclaimed }) =>
        reclaimed || storedVersion !== version || storedHash !== insightContentHash(input),
    )
    .map(({ input }) => input);
}

/**
 * Claim these pull requests for a run, in the transaction that dispatches it (design D11).
 *
 * The claim is not a result. It carries a NULL score — so the table's "a success has a value"
 * invariant is unchanged — and it exists to make two things true: `listEligible` will not select
 * the pull request again while a run is outstanding, and a second click on the same row finds the
 * claim and costs nothing (design D12).
 */
export async function claimInsights(
  db: Queryable,
  workspaceId: string,
  runId: string,
  inputs: readonly InsightInput[],
): Promise<void> {
  const version = insightVersion();
  for (const input of inputs) {
    await db.query(
      `INSERT INTO pr_insights
         (workspace_id, pull_request_id, status, content_hash, insight_version, run_id,
          dispatched_at)
       VALUES ($1,$2,'pending',$3,$4,$5, now())
       ON CONFLICT (workspace_id, pull_request_id) DO UPDATE
         SET status = 'pending',
             complexity_score = NULL,
             complexity_band = NULL,
             description = NULL,
             score_rationale = NULL,
             failure_reason = NULL,
             diff_truncated = false,
             content_hash = EXCLUDED.content_hash,
             insight_version = EXCLUDED.insight_version,
             run_id = EXCLUDED.run_id,
             dispatched_at = EXCLUDED.dispatched_at,
             updated_at = now()
         WHERE pr_insights.human_corrected = false`,
      [workspaceId, input.pullRequestId, insightContentHash(input), version, runId],
    );
  }
}

/** Whether a run is currently outstanding for this pull request — what makes a click idempotent. */
export async function isClaimed(
  db: Queryable,
  workspaceId: string,
  pullRequestId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const { rows } = await db.query<{ claimed: boolean }>(
    `SELECT true AS claimed FROM pr_insights
      WHERE workspace_id = $1 AND pull_request_id = $2 AND status = 'pending'
        AND dispatched_at IS NOT NULL AND dispatched_at >= $3`,
    [workspaceId, pullRequestId, new Date(now.getTime() - INSIGHT_RUN_TTL_MS)],
  );
  return rows.length > 0;
}

export type InsightResult =
  | { status: 'insighted'; score: number; description: string; rationale: string; diffTruncated: boolean }
  | { status: 'failed'; reason: string };

/**
 * Write one result. The band is derived here, never taken from the model (design D6), and a
 * correction is never overwritten by an automatic run. Writing a result resolves the claim the
 * dispatch made, so the pull request is neither pending nor selected again.
 */
export async function recordInsight(
  db: Queryable,
  workspaceId: string,
  input: InsightInput,
  result: InsightResult,
): Promise<void> {
  await db.query(
    `INSERT INTO pr_insights
       (workspace_id, pull_request_id, status, complexity_score, complexity_band, description,
        score_rationale, failure_reason, diff_truncated, content_hash, insight_version)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (workspace_id, pull_request_id) DO UPDATE
       SET status = EXCLUDED.status,
           complexity_score = EXCLUDED.complexity_score,
           complexity_band = EXCLUDED.complexity_band,
           description = EXCLUDED.description,
           score_rationale = EXCLUDED.score_rationale,
           failure_reason = EXCLUDED.failure_reason,
           diff_truncated = EXCLUDED.diff_truncated,
           content_hash = EXCLUDED.content_hash,
           insight_version = EXCLUDED.insight_version,
           run_id = NULL,
           dispatched_at = NULL,
           updated_at = now()
     WHERE pr_insights.human_corrected = false`,
    [
      workspaceId,
      input.pullRequestId,
      result.status,
      result.status === 'insighted' ? result.score : null,
      result.status === 'insighted' ? bandForScore(result.score) : null,
      result.status === 'insighted' ? result.description : null,
      result.status === 'insighted' ? result.rationale : null,
      result.status === 'failed' ? result.reason : null,
      result.status === 'insighted' ? result.diffTruncated : false,
      insightContentHash(input),
      insightVersion(),
    ],
  );
}

/**
 * Write a result for a pull request this pass did not build the request for — a batch collected
 * after the pull request stopped being eligible, most often because it was re-pushed meanwhile.
 *
 * The result was paid for, so it is stored or recorded as failed, never discarded (design D11).
 * The row's content hash is left alone: it describes the content the dispatch was built from, and
 * if that content has since changed, leaving the old hash is exactly what makes the pull request
 * eligible again.
 *
 * Returns false when there is no row to write against at all — the pull request was deleted, and
 * there is nothing left to attach a result to.
 */
export async function recordInsightForClaim(
  db: Queryable,
  workspaceId: string,
  pullRequestId: string,
  result: InsightResult,
): Promise<boolean> {
  const { rows } = await db.query<{ pull_request_id: string }>(
    `UPDATE pr_insights
        SET status = $3,
            complexity_score = $4,
            complexity_band = $5,
            description = $6,
            score_rationale = $7,
            failure_reason = $8,
            diff_truncated = $9,
            run_id = NULL,
            dispatched_at = NULL,
            updated_at = now()
      WHERE workspace_id = $1 AND pull_request_id = $2 AND human_corrected = false
      RETURNING pull_request_id`,
    [
      workspaceId,
      pullRequestId,
      result.status,
      result.status === 'insighted' ? result.score : null,
      result.status === 'insighted' ? bandForScore(result.score) : null,
      result.status === 'insighted' ? result.description : null,
      result.status === 'insighted' ? result.rationale : null,
      result.status === 'failed' ? result.reason : null,
      result.status === 'insighted' ? result.diffTruncated : false,
    ],
  );
  return rows.length > 0;
}

/**
 * An owner sets a complexity score by hand. The band is recomputed from the corrected score by
 * the same fixed mapping, and the correction survives every later automatic run (spec: "A
 * corrected pull request is re-run"). Authorization is the caller's to establish — the server
 * action resolves owner access before reaching here.
 */
export async function overrideComplexity(
  db: Queryable,
  workspaceId: string,
  pullRequestId: string,
  score: number,
  correctedBy: string,
): Promise<void> {
  const { rows } = await db.query<{ exists: boolean }>(
    'SELECT true AS exists FROM pull_requests WHERE workspace_id = $1 AND id = $2',
    [workspaceId, pullRequestId],
  );
  if (!rows[0]) {
    throw new Error(`Pull request ${pullRequestId} not found in workspace ${workspaceId}`);
  }

  await db.query(
    `INSERT INTO pr_insights
       (workspace_id, pull_request_id, status, complexity_score, complexity_band, description,
        score_rationale, content_hash, insight_version, human_corrected, corrected_by)
     VALUES ($1,$2,'insighted',$3,$4,NULL,'Set by a workspace owner','',$5,true,$6)
     ON CONFLICT (workspace_id, pull_request_id) DO UPDATE
       SET status = 'insighted',
           complexity_score = EXCLUDED.complexity_score,
           complexity_band = EXCLUDED.complexity_band,
           score_rationale = EXCLUDED.score_rationale,
           failure_reason = NULL,
           human_corrected = true,
           corrected_by = EXCLUDED.corrected_by,
           updated_at = now()`,
    [workspaceId, pullRequestId, score, bandForScore(score), insightVersion(), correctedBy],
  );
}

export interface InsightState {
  enabled: boolean;
  insighted: number;
  failed: number;
  pending: number;
  corrected: number;
  truncated: number;
  version: string;
  pausedReason: string | null;
  availability: 'off' | 'unconfigured' | 'misconfigured' | 'unavailable' | 'running';
  /**
   * Whether a member may ask for a pull request to be analyzed: insights permitted here and a
   * provider configured (design D12).
   *
   * Deliberately not `availability === 'running'`. A workspace whose only attempt so far failed
   * reads as *unavailable*, and hiding the control there would leave the one path to progress shut
   * behind the failure it is meant to retry.
   */
  canRequest: boolean;
  provider: ProviderState;
}

/** What an owner sees: how much is insighted, pending, and failed, and why it stopped. */
export async function insightState(db: Queryable, workspaceId: string): Promise<InsightState> {
  const settings = await loadInsightSettings(db, workspaceId);
  const { rows } = await db.query<{
    insighted: number;
    failed: number;
    corrected: number;
    truncated: number;
    pending: number;
  }>(
    // *Pending* counts runs actually in flight. It used to be every pull request without an
    // insight, which was defensible under an automatic sweep and is simply false under a
    // request-driven trigger: nothing is coming for a pull request nobody asked about (design D12).
    `SELECT count(*) FILTER (WHERE i.status = 'insighted')::int AS insighted,
            count(*) FILTER (WHERE i.status = 'failed')::int AS failed,
            count(*) FILTER (WHERE i.human_corrected)::int AS corrected,
            count(*) FILTER (WHERE i.diff_truncated)::int AS truncated,
            count(*) FILTER (WHERE i.status = 'pending')::int AS pending
       FROM pr_insights i WHERE i.workspace_id = $1`,
    [workspaceId],
  );
  const row = rows[0]!;
  const provider = providerState('insights');

  let availability: InsightState['availability'];
  if (provider.state === 'unconfigured') availability = 'unconfigured';
  else if (provider.state === 'misconfigured') availability = 'misconfigured';
  else if (!settings.enabled) availability = 'off';
  else if (row.failed > 0 && row.insighted === 0) availability = 'unavailable';
  else availability = 'running';

  return {
    enabled: settings.enabled,
    insighted: row.insighted,
    failed: row.failed,
    corrected: row.corrected,
    truncated: row.truncated,
    pending: row.pending,
    version: insightVersion(),
    pausedReason: settings.pausedReason,
    availability,
    canRequest: provider.state === 'configured' && settings.enabled,
    provider,
  };
}

export interface StoredInsight {
  pullRequestId: string;
  score: number | null;
  band: ComplexityBand | null;
  description: string | null;
  rationale: string | null;
  diffTruncated: boolean;
  humanCorrected: boolean;
  failureReason: string | null;
}
