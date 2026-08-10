/**
 * The insight run (spec: pr-insights "Insight work is bounded and observable", design D8).
 *
 * One chunk per job: take up to `INSIGHT_BATCH_SIZE` eligible pull requests, read each one's
 * bounded diff, run them through the configured provider, write each result as it lands, and
 * re-enqueue while eligible work remains. Per-pull-request jobs would put 25× the row churn
 * through a queue whose priority ordering exists to keep this work behind ingestion.
 *
 * The diffs read here exist only for the life of this call. They are handed to the provider and
 * dropped; nothing in this module writes one anywhere (design D7).
 */
import { startRun, collectRun } from '../ai/run';
import type { AiOutcome, AiProvider, AiRequest } from '../ai/provider';
import { interpretResult, type AiValidator } from '../ai/result';
import type { Database } from '../db/driver';
import type { GitHubRestClient } from '../github/rest';
import type { RateLimitTracker } from '../github/rate-limit';
import { RetryableError } from '../jobs/errors';
import { enqueue } from '../jobs/queue';
import { loadMetricSettings } from '../analysis/settings';
import { readBoundedDiff, type BoundedDiff } from './diff';
import { isComplexityScore, type InsightInput } from './model';
import { INSIGHT_SCHEMA, INSTRUCTION_PREFIX, pullRequestContent } from './prompt';
import {
  listEligible,
  loadInsightSettings,
  recordInsight,
  saveInsightSettings,
} from './store';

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

export interface InsightOutcome {
  eligible: number;
  requested: number;
  insighted: number;
  failed: number;
  /** The batch id on a provider that batches; null when the run completed in place. */
  batchId: string | null;
  /** Set when the run declined to start or stopped early; the reason is visible to owners. */
  pausedReason: string | null;
  /** More eligible work remains and a follow-up job has been enqueued. */
  more: boolean;
}

function writer(
  database: Database,
  workspaceId: string,
  inputs: Map<string, InsightInput>,
  truncation: Map<string, boolean>,
  tally: { insighted: number; failed: number },
) {
  return async (outcome: AiOutcome) => {
    const input = inputs.get(outcome.customId);
    // The pull request changed or was corrected since the request was built; the stale result is
    // dropped rather than written against content it no longer describes.
    if (!input) return;

    const checked = interpretResult(outcome, validateInsight);
    await database.transaction((tx) =>
      recordInsight(
        tx,
        workspaceId,
        input,
        checked.status === 'ok'
          ? {
              status: 'insighted',
              score: checked.value.score,
              description: checked.value.description,
              rationale: checked.value.rationale,
              diffTruncated: truncation.get(outcome.customId) ?? false,
            }
          : { status: 'failed', reason: checked.reason },
      ),
    );
    if (checked.status === 'ok') tally.insighted++;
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
): Promise<InsightOutcome> {
  const idle: InsightOutcome = {
    eligible: 0,
    requested: 0,
    insighted: 0,
    failed: 0,
    batchId: null,
    pausedReason: null,
    more: false,
  };

  const settings = await loadInsightSettings(database, workspaceId);
  if (!settings.enabled) {
    // Off means off: no diff is retrieved and no provider call is made for this workspace.
    return { ...idle, pausedReason: 'Insights are disabled' };
  }

  const batchSize = deps.batchSize ?? INSIGHT_BATCH_SIZE;
  const eligible = await listEligible(database, workspaceId, { limit: batchSize });
  if (eligible.length === 0) return idle;

  // The bound is checked before a single diff is fetched, so reaching it pauses the work rather
  // than spending on it first (spec: "A spend bound is reached").
  const estimate = eligible.length * ESTIMATED_CENTS_PER_INSIGHT;
  if (
    settings.spendBoundCents !== null &&
    settings.spendConsumedCents + estimate > settings.spendBoundCents
  ) {
    const reason =
      `Paused: generating insights for ${eligible.length} pull requests would exceed the ` +
      `${settings.spendBoundCents}c spend bound (${settings.spendConsumedCents}c used)`;
    await saveInsightSettings(database, workspaceId, { pausedReason: reason });
    return { ...idle, eligible: eligible.length, pausedReason: reason };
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
    return { ...idle, eligible: eligible.length, pausedReason };
  }

  const tally = { insighted: 0, failed: 0 };
  const handle = await startRun(database, workspaceId, deps.provider, {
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
    onResult: writer(database, workspaceId, inputs, truncation, tally),
    priority: INSIGHT_JOB_PRIORITY,
  });

  await saveInsightSettings(database, workspaceId, {
    spendConsumedCents: settings.spendConsumedCents + requests.length * ESTIMATED_CENTS_PER_INSIGHT,
    pausedReason,
  });

  // Only re-enqueue when this pass actually made progress; otherwise a chunk that fails for every
  // item would loop the queue forever.
  const more = pausedReason === null && tally.insighted > 0 && eligible.length === batchSize;
  if (more) {
    await enqueue(database, {
      workspaceId,
      type: 'workspace.generate_insights',
      payload: {},
      dedupeKey: `insights:${workspaceId}`,
      priority: INSIGHT_JOB_PRIORITY,
    });
  }

  return {
    eligible: eligible.length,
    requested: requests.length,
    insighted: tally.insighted,
    failed: tally.failed,
    batchId: handle.state === 'submitted' ? handle.runId : null,
    pausedReason,
    more,
  };
}

export interface CollectInsightsOutcome {
  insighted: number;
  failed: number;
  pending: boolean;
}

/**
 * Ingest a finished insight batch. Only reached on a provider that batches — a synchronous run
 * has written everything by the time it returns.
 *
 * The truncation flags of the submitting run are gone by now, so a batch-collected insight is
 * recorded without one. That is the honest reading: this process did not see the diff.
 */
export async function collectInsights(
  database: Database,
  workspaceId: string,
  batchId: string,
  deps: Pick<InsightDeps, 'provider'>,
): Promise<CollectInsightsOutcome> {
  const inputs = new Map(
    (await listEligible(database, workspaceId, { limit: INSIGHT_BATCH_SIZE * 4 })).map((input) => [
      input.pullRequestId,
      input,
    ]),
  );
  const tally = { insighted: 0, failed: 0 };

  const { pending } = await collectRun(database, workspaceId, deps.provider, batchId, {
    feature: 'insights',
    onResult: writer(database, workspaceId, inputs, new Map(), tally),
    priority: INSIGHT_JOB_PRIORITY,
  });

  return { ...tally, pending };
}
