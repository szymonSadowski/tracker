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
import {
  claimForRun,
  isClaimed as claimHeld,
  observedStatus,
  reclaimBefore,
  unclaimedClause,
  BATCH_RUN_TTL_MS,
  SYNC_RUN_TTL_MS,
  type DispatchKind,
} from '../ai/claims';
import { aiDefaults } from '../config/env';
import { outstandingRequestIds } from '../jobs/requests';
import { deriveAvailability, type AiAvailability } from '../surfaces/ai-availability';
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

/*
 * The spend period, the charge, and the admission gate live in `../ai/ledger`, against both
 * features' settings tables. They were implemented here and in `classification/store` identically,
 * differing only in the table name.
 */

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
 * How long a dispatched run may stay unresolved before its claim is reclaimed. Both AI features
 * share these, and which applies to a claim is the kind of run that set it (design D14); see
 * `../db/claim-window` for why each is the length it is.
 */
export const INSIGHT_RUN_TTL_MS = { sync: SYNC_RUN_TTL_MS, batch: BATCH_RUN_TTL_MS } as const;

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
  const horizons = reclaimBefore(options.now);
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
        -- A claim younger than its kind's run TTL holds the pull request; an older one has been
        -- abandoned by whatever dispatched it and is reclaimed here (design D14).
        AND ${unclaimedClause('i', { sync: '$5', batch: '$6' })}
      ORDER BY COALESCE(pr.merged_at, pr.opened_at) DESC
      LIMIT $3`,
    [
      workspaceId,
      options.repositoryId ?? null,
      options.limit ?? 100,
      requested,
      horizons.sync,
      horizons.batch,
    ],
  );

  /**
   * Naming pull requests *is* the reason to analyze them (spec: "An insight can be asked for
   * again").
   *
   * The staleness test — changed content, or a bumped revision — is how a pass with no instructions
   * decides what is worth spending on. A member who clicked a particular row has already decided,
   * and answering "it is unchanged, so no" refuses the one case they are most likely to want: an
   * insight that came back wrong on content that is perfectly current.
   *
   * What still applies is everything that protects them from themselves or from cost: a correction
   * is never overwritten, a claim in flight is never doubled, and the spend gate is upstream of
   * this. What is dropped is only the guess about whether they meant it.
   */
  const asked = requested !== null;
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
        asked || reclaimed || storedVersion !== version || storedHash !== insightContentHash(input),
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
  /** How long the claim may be held is decided by this, and it is stored on it (design D14). */
  dispatch: DispatchKind,
): Promise<void> {
  await claimForRun(
    db,
    'insights',
    workspaceId,
    runId,
    insightVersion(),
    inputs.map((input) => ({
      pullRequestId: input.pullRequestId,
      contentHash: insightContentHash(input),
    })),
    dispatch,
  );
}

/** Whether a run is currently outstanding for this pull request — what makes a click idempotent. */
export async function isClaimed(
  db: Queryable,
  workspaceId: string,
  pullRequestId: string,
  now: Date = new Date(),
): Promise<boolean> {
  return claimHeld(db, 'insights', workspaceId, pullRequestId, now);
}

export type InsightResult =
  | {
      status: 'insighted';
      score: number;
      description: string;
      rationale: string;
      diffTruncated: boolean;
    }
  | { status: 'failed'; reason: string };

/**
 * The columns a delivered success owns, kept when a *failure* lands on a row that already holds
 * one (spec: "A repeat request fails").
 *
 * Asking for a second opinion must not cost the first. A re-analysis that comes back malformed, or
 * whose diff could not be read, leaves the pull request exactly as it was — the alternative is that
 * clicking a button trades a good insight for an empty cell, which no one would click twice.
 *
 * A first analysis that fails has nothing to keep and records the failure as normal.
 */
function keptOnFailure(column: string): string {
  return `${column} = CASE WHEN EXCLUDED.status = 'failed' AND pr_insights.status = 'insighted'
                           THEN pr_insights.${column} ELSE EXCLUDED.${column} END`;
}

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
       SET ${keptOnFailure('status')},
           ${keptOnFailure('complexity_score')},
           ${keptOnFailure('complexity_band')},
           ${keptOnFailure('description')},
           ${keptOnFailure('score_rationale')},
           ${keptOnFailure('diff_truncated')},
           -- The reason is recorded either way: a preserved insight still says what the attempt
           -- to replace it ran into, rather than failing silently.
           failure_reason = EXCLUDED.failure_reason,
           -- The hash and revision describe the value the row is holding, so a preserved insight
           -- keeps the ones it was built from. Stamping the failed attempt's content here would
           -- claim the old insight describes the new content, which is what it does not do.
           ${keptOnFailure('content_hash')},
           ${keptOnFailure('insight_version')},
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
    // Same rule as `recordInsight`: a failure that lands on a row already holding an insight leaves
    // it there. On this path the row is the only record of what was dispatched, so the alternative
    // would be a batch of failures wiping every insight it was asked to refresh.
    `UPDATE pr_insights
        SET status = CASE WHEN $3 = 'failed' AND status = 'insighted' THEN status ELSE $3 END,
            complexity_score = CASE WHEN $3 = 'failed' AND status = 'insighted'
                                    THEN complexity_score ELSE $4 END,
            complexity_band = CASE WHEN $3 = 'failed' AND status = 'insighted'
                                   THEN complexity_band ELSE $5 END,
            description = CASE WHEN $3 = 'failed' AND status = 'insighted'
                               THEN description ELSE $6 END,
            score_rationale = CASE WHEN $3 = 'failed' AND status = 'insighted'
                                   THEN score_rationale ELSE $7 END,
            diff_truncated = CASE WHEN $3 = 'failed' AND status = 'insighted'
                                  THEN diff_truncated ELSE $9 END,
            failure_reason = $8,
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
  availability: AiAvailability;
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
  }>(
    `SELECT count(*) FILTER (WHERE i.status = 'insighted')::int AS insighted,
            count(*) FILTER (WHERE i.status = 'failed')::int AS failed,
            count(*) FILTER (WHERE i.human_corrected)::int AS corrected,
            count(*) FILTER (WHERE i.diff_truncated)::int AS truncated
       FROM pr_insights i WHERE i.workspace_id = $1`,
    [workspaceId],
  );
  const row = rows[0]!;

  /**
   * *Pending* counts the pull requests an answer is owed for. It used to be every pull request
   * without an insight, which was defensible under an automatic sweep and is simply false under a
   * request-driven trigger: nothing is coming for a pull request nobody asked about (design D12).
   *
   * Owed means either half of the wait, counted once: a claim still within its TTL, or a queued job
   * naming the pull request (task 10.2). Counting only claims made an owner's number lag every
   * request by however long the queue took to move — the same blindness the pull request list had,
   * on the surface that exists to report progress. Counting the stored status raw, before that,
   * reported abandoned claims as work in progress: a queue that was not moving because it was not
   * a queue.
   */
  const horizons = reclaimBefore();
  const { rows: outstanding } = await db.query<{ pending: number }>(
    `SELECT count(*)::int AS pending FROM (
       SELECT i.pull_request_id::text
         FROM pr_insights i
        WHERE i.workspace_id = $1
          AND ${observedStatus('i', { sync: '$2', batch: '$3' })} = 'pending'
        UNION
       ${outstandingRequestIds('$1')}
     ) owed`,
    [workspaceId, horizons.sync, horizons.batch],
  );
  const pending = outstanding[0]?.pending ?? 0;
  const provider = providerState('insights');

  /**
   * Derived where classification derives it, from the same three counts (design D13). `pending` is
   * the input this used to be missing: without it, one failure over four analyses in flight read as
   * total failure while those four were running.
   */
  const availability = deriveAvailability({
    provider: provider.state,
    enabled: settings.enabled,
    succeeded: row.insighted,
    failed: row.failed,
    outstanding: pending,
  });

  return {
    enabled: settings.enabled,
    insighted: row.insighted,
    failed: row.failed,
    corrected: row.corrected,
    truncated: row.truncated,
    pending,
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
