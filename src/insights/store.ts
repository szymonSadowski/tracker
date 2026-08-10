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
 * Pull requests eligible for an insight: those whose insight inputs changed, or whose revision is
 * stale, excluding any an owner has corrected by hand.
 *
 * The whole query runs over stored data. **No diff is fetched to decide this** — that is the
 * point of hashing the commit oids rather than the diff itself (spec: "Staleness is determined
 * without retrieving the diff").
 */
export async function listEligible(
  db: Queryable,
  workspaceId: string,
  options: { limit?: number; repositoryId?: string } = {},
): Promise<InsightInput[]> {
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
            i.content_hash AS stored_hash, i.insight_version AS stored_version
       FROM pull_requests pr
       JOIN repositories r ON r.id = pr.repository_id
       LEFT JOIN pr_insights i
         ON i.workspace_id = pr.workspace_id AND i.pull_request_id = pr.id
      WHERE pr.workspace_id = $1
        AND ($2::uuid IS NULL OR pr.repository_id = $2)
        AND COALESCE(i.human_corrected, false) = false
      ORDER BY COALESCE(pr.merged_at, pr.opened_at) DESC
      LIMIT $3`,
    [workspaceId, options.repositoryId ?? null, options.limit ?? 100],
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
    }))
    .filter(
      ({ input, storedHash, storedVersion }) =>
        storedVersion !== version || storedHash !== insightContentHash(input),
    )
    .map(({ input }) => input);
}

export type InsightResult =
  | { status: 'insighted'; score: number; description: string; rationale: string; diffTruncated: boolean }
  | { status: 'failed'; reason: string };

/**
 * Write one result. The band is derived here, never taken from the model (design D6), and a
 * correction is never overwritten by an automatic run.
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
    total: number;
  }>(
    `SELECT count(*) FILTER (WHERE i.status = 'insighted')::int AS insighted,
            count(*) FILTER (WHERE i.status = 'failed')::int AS failed,
            count(*) FILTER (WHERE i.human_corrected)::int AS corrected,
            count(*) FILTER (WHERE i.diff_truncated)::int AS truncated,
            (SELECT count(*)::int FROM pull_requests WHERE workspace_id = $1) AS total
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
    pending: Math.max(0, row.total - row.insighted - row.failed),
    version: insightVersion(),
    pausedReason: settings.pausedReason,
    availability,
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
