/**
 * The insight run (spec: pr-insights "Insight work is bounded and observable", design D8, D11,
 * D12).
 *
 * One chunk per job: take up to `INSIGHT_BATCH_SIZE` of the pull requests that were *asked about*,
 * read each one's bounded diff, run them through the configured provider, write each result as it
 * lands, and re-enqueue while requested work remains. Nothing enqueues this on a timer — a person
 * asks, and a chunk carrying one item is the common case (design D12).
 *
 * Two rules from D11 hold this together, and both were learned the hard way:
 *
 * - **A dispatch claims what it dispatched.** The claim is written before the provider is called,
 *   so nothing selects the same pull requests again while a batch is outstanding.
 * - **Spend is charged when a result lands**, at reported usage where the provider gives it. A run
 *   that never delivers costs the ledger nothing, because it produced nothing.
 *
 * The diffs read here exist only for the life of this call. They are handed to the provider and
 * dropped; nothing in this module writes one anywhere (design D7).
 */
import { randomUUID } from 'node:crypto';
import { startRun, collectRun } from '../ai/run';
import type { AiOutcome, AiProvider, AiRequest } from '../ai/provider';
import { interpretResult, type AiValidator } from '../ai/result';
import { relabelRun, releaseRun } from '../ai/claims';
import { admit, ledgerMeter, setPausedReason } from '../ai/ledger';
import { SpendMeter, usageCents } from '../ai/spend';
import type { Database } from '../db/driver';
import type { GitHubRestClient } from '../github/rest';
import type { RateLimitTracker } from '../github/rate-limit';
import { RetryableError } from '../jobs/errors';
import { enqueue } from '../jobs/queue';
import { loadMetricSettings } from '../analysis/settings';
import { readBoundedDiff, type BoundedDiff } from './diff';
import { isComplexityScore, type InsightInput } from './model';
import { INSIGHT_SCHEMA, INSTRUCTION_PREFIX, pullRequestContent } from './prompt';
import { claimInsights, listEligible, recordInsight, recordInsightForClaim } from './store';

/** Below classification (200), which is below the file fill-in (150) (design D8). */
export const INSIGHT_JOB_PRIORITY = 210;

/** A chunk of 25 at concurrency 4 fits inside the drain deployment's wall-clock budget. */
export const INSIGHT_BATCH_SIZE = 25;

/**
 * Well above the classification estimate: this prompt carries diff content, so it is a much
 * larger request (design R3). A guess until the gateway's pricing and the real average diff size
 * are known — it only sets when the bound trips, and correcting it is a constant change.
 */
export const ESTIMATED_CENTS_PER_INSIGHT = 10;

/**
 * Tokens per request. The output is a sentence, a number, and a short rationale — but on models
 * where adaptive thinking is on by default (Claude Sonnet 5, Opus 5) `max_tokens` caps thinking
 * *and* response text together, and judging complexity from a diff is exactly the kind of question
 * that thinks before it answers. Larger than classification's for that reason.
 *
 * It is a ceiling, not a spend: a model that does not think bills only what it generates.
 */
export const MAX_TOKENS_PER_INSIGHT = 4096;

export interface InsightValue {
  score: number;
  description: string;
  rationale: string;
}

/**
 * An out-of-range score, an empty description, or a malformed payload is a failure. Nothing is
 * coerced, and in particular nothing is inferred from the change's size (spec: "Insight failures
 * degrade to absence, never to a default").
 */
export const validateInsight: AiValidator<InsightValue> = (raw) => {
  if (raw === null || typeof raw !== 'object') {
    return { ok: false, reason: 'Model returned no structured output' };
  }
  const value = raw as { complexity?: unknown; description?: unknown; rationale?: unknown };
  if (!isComplexityScore(value.complexity)) {
    return {
      ok: false,
      reason: `Model returned a complexity score outside 1 to 5: ${String(value.complexity)}`,
    };
  }
  if (typeof value.description !== 'string' || value.description.trim() === '') {
    return { ok: false, reason: 'Model returned no description' };
  }
  return {
    ok: true,
    value: {
      score: value.complexity,
      description: value.description.trim(),
      rationale: typeof value.rationale === 'string' ? value.rationale.trim() : '',
    },
  };
};

export interface InsightDeps {
  provider: AiProvider;
  rest: GitHubRestClient;
  rateLimit: RateLimitTracker;
  batchSize?: number;
}

export interface InsightOptions {
  /**
   * The pull requests someone asked about. Absent means every eligible one — which nothing on the
   * schedule does any more, and which is left available for a deliberate bulk re-run after a
   * revision bump (design D12).
   */
  pullRequestIds?: readonly string[];
}

export interface InsightOutcome {
  eligible: number;
  requested: number;
  /** Pull requests this pass claimed and sent. Progress is measured by this, not by results. */
  dispatched: number;
  insighted: number;
  failed: number;
  /** Results that arrived for a pull request no longer in the database at all. */
  dropped: number;
  /** The batch id on a provider that batches; null when the run completed in place. */
  batchId: string | null;
  /** Set when the run declined to start or stopped early; the reason is visible to owners. */
  pausedReason: string | null;
  /** More requested work remains and a follow-up job has been enqueued. */
  more: boolean;
}

export interface InsightTally {
  insighted: number;
  failed: number;
  dropped: number;
}

/**
 * Write one result and charge for it.
 *
 * Two things this deliberately does not do. It does not discard a result whose pull request is no
 * longer in the eligible set: that result was paid for, and it is stored against the claim the
 * dispatch left behind, or recorded as failed — never dropped on the floor (design D11). And it
 * does not charge the estimate when the provider said what the work cost: the estimate seeds the
 * gate, reported usage settles the ledger.
 */
function writer(
  database: Database,
  workspaceId: string,
  inputs: Map<string, InsightInput>,
  truncation: Map<string, boolean>,
  tally: InsightTally,
  meter: SpendMeter,
) {
  return async (outcome: AiOutcome) => {
    const checked = interpretResult(outcome, validateInsight);
    const result =
      checked.status === 'ok'
        ? ({
            status: 'insighted',
            score: checked.value.score,
            description: checked.value.description,
            rationale: checked.value.rationale,
            diffTruncated: truncation.get(outcome.customId) ?? false,
          } as const)
        : ({ status: 'failed', reason: checked.reason } as const);

    const input = inputs.get(outcome.customId);
    const stored = await database.transaction((tx) =>
      input
        ? recordInsight(tx, workspaceId, input, result).then(() => true)
        : recordInsightForClaim(tx, workspaceId, outcome.customId, result),
    );

    await meter.charge(usageCents(outcome.usage) ?? ESTIMATED_CENTS_PER_INSIGHT);

    if (!stored) tally.dropped++;
    else if (checked.status === 'ok') tally.insighted++;
    else tally.failed++;
  };
}

/**
 * Generate insights for one chunk of eligible pull requests.
 *
 * Every gate returns rather than throws: insights being off, paused, or out of budget is a normal
 * state of the product, not an error in it. The one exception is the rate limit pause, which is a
 * `RetryableError` so the queue reschedules the chunk behind ingestion rather than dropping it.
 */
export async function generateInsights(
  database: Database,
  workspaceId: string,
  deps: InsightDeps,
  options: InsightOptions = {},
): Promise<InsightOutcome> {
  const idle: InsightOutcome = {
    eligible: 0,
    requested: 0,
    dispatched: 0,
    insighted: 0,
    failed: 0,
    dropped: 0,
    batchId: null,
    pausedReason: null,
    more: false,
  };

  const batchSize = deps.batchSize ?? INSIGHT_BATCH_SIZE;

  /**
   * The shared gate (design D11, R6). The period is rolled first, so a workspace paused by the
   * previous period's bound is released by time rather than by someone noticing; off means off, so
   * nothing is even listed and no diff is retrieved; and the bound takes the affordable *prefix*
   * rather than refusing the chunk — a workspace with 20 pull requests awaiting analysis and
   * headroom for 12 should analyze 12, not zero (design D8 as amended).
   */
  const admission = await admit(database, 'insights', workspaceId, {
    estimateCentsPerItem: ESTIMATED_CENTS_PER_INSIGHT,
    disabledReason: 'Insights are disabled',
    candidates: () =>
      listEligible(database, workspaceId, {
        limit: batchSize,
        pullRequestIds: options.pullRequestIds,
      }),
  });
  const eligible = admission.admitted;
  if (eligible.length === 0) {
    return { ...idle, eligible: admission.eligible, pausedReason: admission.pausedReason };
  }

  const metricSettings = await loadMetricSettings(database, workspaceId);
  const requests: AiRequest[] = [];
  const inputs = new Map<string, InsightInput>();
  const truncation = new Map<string, boolean>();
  let pausedReason: string | null = null;

  for (const input of eligible) {
    let diff: BoundedDiff;
    try {
      diff = await readBoundedDiff(
        { owner: input.owner, repo: input.repo, number: input.number },
        {
          rest: deps.rest,
          rateLimit: deps.rateLimit,
          churnExclusionPatterns: metricSettings.churnExclusionPatterns,
        },
      );
    } catch (error) {
      // Below the rate limit safety threshold: stop building the chunk and run what we have.
      // Insight generation never consumes the budget ingestion needs.
      if (error instanceof RetryableError) {
        pausedReason = error.message;
        break;
      }
      // The diff could not be retrieved for this one pull request. It gets no insight and none is
      // inferred from its size; it simply stays eligible (spec: "Retrieval is unavailable").
      continue;
    }

    inputs.set(input.pullRequestId, input);
    truncation.set(input.pullRequestId, diff.truncated);
    requests.push({
      customId: input.pullRequestId,
      content: pullRequestContent(input, diff),
    });
  }

  if (requests.length === 0) {
    return { ...idle, eligible: admission.eligible, pausedReason };
  }

  const tally: InsightTally = { insighted: 0, failed: 0, dropped: 0 };
  const meter = ledgerMeter(database, 'insights', workspaceId);
  const runId = randomUUID();

  /**
   * Claim before dispatch, in one transaction. Between a batch's submission and its collection the
   * pull requests it covers are neither insighted nor eligible — without a claim they read as
   * eligible, and the next pass re-fetches their diffs and submits them a second time (design
   * D11). A claim this run then abandons is reclaimed after the run TTL for its dispatch kind,
   * which is recorded on the claim here because only this side knows which provider it went to
   * (design D14).
   */
  await database.transaction((tx) =>
    claimInsights(
      tx,
      workspaceId,
      runId,
      requests.map((request) => inputs.get(request.customId)!),
      deps.provider.dispatch,
    ),
  );

  let handle;
  try {
    handle = await startRun(database, workspaceId, deps.provider, {
      feature: 'insights',
      task: {
        instructionPrefix: INSTRUCTION_PREFIX,
        schema: INSIGHT_SCHEMA as unknown as { [key: string]: unknown },
        schemaName: 'pull_request_insight',
        maxTokens: MAX_TOKENS_PER_INSIGHT,
        model: deps.provider.model,
        effort: 'medium',
      },
      requests,
      onResult: writer(database, workspaceId, inputs, truncation, tally, meter),
      priority: INSIGHT_JOB_PRIORITY,
    });
  } catch (error) {
    // Nothing was dispatched, so nothing is owed: the claims go back and these pull requests are
    // eligible again immediately rather than after the run TTL.
    await releaseRun(database, 'insights', workspaceId, runId);
    throw error;
  }

  // A batching provider names the run only once it has accepted it, and the collecting job is
  // given that name and nothing else. The claims move to it so the collector can find them.
  if (handle.state === 'submitted') {
    await relabelRun(database, 'insights', workspaceId, runId, handle.runId);
  }
  await meter.flush();

  await setPausedReason(database, 'insights', workspaceId, pausedReason);

  /**
   * Progress is what this pass *dispatched*, not what it received. Requiring a delivered result is
   * a condition the batch path can never satisfy — `startRun` returns before a batch has produced
   * anything — so a chunk could never enqueue its successor and a requested set larger than one
   * chunk simply stopped after the first (design D11).
   */
  const more = pausedReason === null && requests.length === batchSize;
  if (more) {
    await enqueue(database, {
      workspaceId,
      type: 'workspace.generate_insights',
      payload: options.pullRequestIds ? { pullRequestIds: [...options.pullRequestIds] } : {},
      // Keyed on the run, not the workspace: a key this job already holds would collapse the
      // successor into the job enqueueing it, which is the one collapse that must not happen.
      dedupeKey: `insights:${workspaceId}:run:${runId}`,
      priority: INSIGHT_JOB_PRIORITY,
    });
  }

  return {
    eligible: admission.eligible,
    requested: requests.length,
    dispatched: requests.length,
    insighted: tally.insighted,
    failed: tally.failed,
    dropped: tally.dropped,
    batchId: handle.state === 'submitted' ? handle.runId : null,
    pausedReason,
    more,
  };
}

export interface CollectInsightsOutcome extends InsightTally {
  pending: boolean;
}

/**
 * Ingest a finished insight batch. Only reached on a provider that batches — a synchronous run
 * has written everything by the time it returns.
 *
 * This is where a batch path's spend is actually charged: the submitting pass claimed the pull
 * requests and paid nothing, and the ledger moves here, per delivered result (design D11).
 *
 * The submitting run's inputs are gone by now, so results are written against the claims it left
 * behind. The truncation flags are gone with them, and a batch-collected insight is recorded
 * without one — the honest reading, since this process did not see the diff.
 */
export async function collectInsights(
  database: Database,
  workspaceId: string,
  batchId: string,
  deps: Pick<InsightDeps, 'provider'> & { poll?: number },
): Promise<CollectInsightsOutcome> {
  const tally: InsightTally = { insighted: 0, failed: 0, dropped: 0 };
  const meter = ledgerMeter(database, 'insights', workspaceId);

  const { pending } = await collectRun(database, workspaceId, deps.provider, batchId, {
    feature: 'insights',
    onResult: writer(database, workspaceId, new Map(), new Map(), tally, meter),
    priority: INSIGHT_JOB_PRIORITY,
    poll: deps.poll,
  });
  await meter.flush();

  return { ...tally, pending };
}
