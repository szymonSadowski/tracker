/**
 * The classification run (spec: work-classification "Classification work is bounded and
 * observable", design D1).
 *
 * The service supplies three things — the task, the requests, and what to do with each answer —
 * and `startRun` decides whether that means submitting a batch or making calls now. Nothing here
 * knows which; there is no `if (batch)` in this file, and adding a provider does not put one here
 * (spec: ai-provider "A feature starts a run").
 *
 * Both halves degrade to absence: a provider that is down leaves pull requests unclassified and
 * eligible for a later run, and no deterministic metric notices.
 */
import { randomUUID } from 'node:crypto';
import { collectRun, startRun } from '../ai/run';
import type { AiOutcome, AiProvider, AiTask } from '../ai/provider';
import { interpretResult, type AiValidator } from '../ai/result';
import { claimForRun, claimedByRun, relabelRun, releaseRun } from '../ai/claims';
import { admit, ledgerMeter, setPausedReason } from '../ai/ledger';
import { SpendMeter, usageCents } from '../ai/spend';
import type { Database } from '../db/driver';
import { INSTRUCTION_PREFIX, pullRequestContent, WORK_TYPE_SCHEMA } from './prompt';
import { listEligible, recordClassification, recordClassificationForClaim } from './store';
import {
  classificationVersion,
  contentHash,
  isWorkType,
  type ClassificationInput,
  type WorkType,
} from './model';

/**
 * Tokens per request. The output is three short fields, but this is not a budget for the output
 * alone: on models where adaptive thinking is on by default — Claude Sonnet 5 and Opus 5, unlike
 * Haiku 4.5 — `max_tokens` caps thinking *and* response text together. Sized for the answer plus
 * the reasoning that precedes it, because a ceiling that only fits the answer truncates it.
 *
 * It is a ceiling, not a spend: a model that does not think bills only what it generates.
 */
export const MAX_TOKENS_PER_CLASSIFICATION = 2048;

export interface ClassificationValue {
  workType: WorkType;
  confidence: number;
  rationale: string;
}

/**
 * The question, for a given model (design D2). A byte-stable instruction block, a closed output
 * schema, and low effort: the judgement is a short one over a small space. Which provider answers
 * it, and whether that provider batches, is decided in `src/ai/` and is invisible here.
 *
 * The payload rule is load-bearing: titles, bodies, commit messages, paths, and counts — **never
 * file contents** (spec: pr-insights "Classification remains free of source code"). Insights read
 * diffs; classification does not.
 */
export function classificationTask(model: string): AiTask {
  return {
    instructionPrefix: INSTRUCTION_PREFIX,
    schema: WORK_TYPE_SCHEMA as unknown as { [key: string]: unknown },
    schemaName: 'work_type',
    maxTokens: MAX_TOKENS_PER_CLASSIFICATION,
    model,
    effort: 'low',
  };
}

/**
 * Read one model payload. An out-of-set type, a malformed payload, or a missing field is a
 * failure — never coerced into the nearest valid type (spec: "The model returns an unrecognized
 * type").
 */
export const validateClassification: AiValidator<ClassificationValue> = (raw) => {
  if (raw === null || typeof raw !== 'object') {
    return { ok: false, reason: 'Model returned no structured output' };
  }
  const value = raw as { type?: unknown; confidence?: unknown; rationale?: unknown };
  if (!isWorkType(value.type)) {
    return {
      ok: false,
      reason: `Model returned work type outside the fixed set: ${String(value.type)}`,
    };
  }
  const confidence = typeof value.confidence === 'number' ? value.confidence : null;
  if (confidence === null || Number.isNaN(confidence)) {
    return { ok: false, reason: 'Model returned no usable confidence' };
  }
  return {
    ok: true,
    value: {
      workType: value.type,
      confidence: Math.min(1, Math.max(0, confidence)),
      rationale: typeof value.rationale === 'string' ? value.rationale : '',
    },
  };
};

/** Below the file fill-in (150): classification never delays ingestion or analysis. */
export const CLASSIFICATION_JOB_PRIORITY = 200;

/** Pull requests per batch. Well under the API's ceiling; keeps a paused run cheap to resume. */
export const CLASSIFICATION_BATCH_SIZE = 100;

/**
 * A rough per-pull-request cost in cents, used to check a spend bound *before* enqueueing rather
 * than discovering it afterwards. Deliberately an estimate: the bound exists to stop runaway
 * spend, and refusing to start is the safe direction to be wrong in.
 */
export const ESTIMATED_CENTS_PER_CLASSIFICATION = 1;

export interface ClassifyOutcome {
  enqueued: number;
  /** The batch id on a provider that batches; null when the run completed in place. */
  batchId: string | null;
  classified: number;
  failed: number;
  /** Results that arrived for a pull request with neither a current input nor a claim. */
  dropped: number;
  /** Set when the run declined to start; the reason is visible to owners. */
  pausedReason: string | null;
}

export interface ClassifyDeps {
  provider: AiProvider;
  batchSize?: number;
  /** Which poll of a deferred run this is; see `enqueueCollect`. Collect path only. */
  poll?: number;
}

/**
 * Write one result. Kept as a closure over the inputs the run was built from so a result for a
 * pull request that has since changed, or been corrected by an owner, is dropped rather than
 * written against content it no longer describes.
 */
function resultWriter(
  database: Database,
  workspaceId: string,
  inputs: Map<string, ClassificationInput>,
  tally: { classified: number; failed: number; dropped: number },
  meter: SpendMeter,
) {
  return async (outcome: AiOutcome) => {
    // Charged on delivery, at reported usage where the provider gives it, and before the input
    // lookup below: the provider did the work and billed for it whether or not the answer is still
    // one we can use. Charging at dispatch billed for batches that never returned, and billed the
    // whole eligible count rather than the requests actually built (design D11).
    await meter.charge(usageCents(outcome.usage) ?? ESTIMATED_CENTS_PER_CLASSIFICATION);

    const checked = interpretResult(outcome, validateClassification);
    const result =
      checked.status === 'ok'
        ? ({
            status: 'classified',
            workType: checked.value.workType,
            confidence: checked.value.confidence,
            rationale: checked.value.rationale,
          } as const)
        : ({ status: 'failed', reason: checked.reason } as const);

    /**
     * A result whose pull request has since changed, or been corrected by an owner, is not thrown
     * away: it was paid for, and it is stored against the claim the dispatch left behind (design
     * D11). Only a result with neither an input nor a claim is a genuine drop.
     */
    const input = inputs.get(outcome.customId);
    const stored = await database.transaction((tx) =>
      input
        ? recordClassification(tx, workspaceId, input, result).then(() => true)
        : recordClassificationForClaim(tx, workspaceId, outcome.customId, result),
    );

    if (!stored) tally.dropped++;
    else if (checked.status === 'ok') tally.classified++;
    else tally.failed++;
  };
}

/**
 * Run classification over the eligible pull requests, if the workspace is configured to allow it.
 *
 * Every gate here returns rather than throws: classification being off, paused, or out of budget
 * is a normal state of the product, not an error in it.
 */
export async function startClassificationBatch(
  database: Database,
  workspaceId: string,
  deps: ClassifyDeps,
): Promise<ClassifyOutcome> {
  const idle = { enqueued: 0, batchId: null, classified: 0, failed: 0, dropped: 0 };

  // The shared gate (design R6, D11): the period is rolled first, so a new one releases a
  // workspace the previous period's bound paused; nothing is listed at all while the feature is
  // off; and the bound takes the affordable prefix rather than refusing a chunk it has partial
  // headroom for.
  const admission = await admit(database, 'classification', workspaceId, {
    estimateCentsPerItem: ESTIMATED_CENTS_PER_CLASSIFICATION,
    disabledReason: 'Classification is disabled',
    candidates: () =>
      listEligible(database, workspaceId, { limit: deps.batchSize ?? CLASSIFICATION_BATCH_SIZE }),
  });
  const eligible = admission.admitted;
  if (eligible.length === 0) return { ...idle, pausedReason: admission.pausedReason };

  const inputs = new Map(eligible.map((input) => [input.pullRequestId, input]));
  const tally = { classified: 0, failed: 0, dropped: 0 };
  const meter = ledgerMeter(database, 'classification', workspaceId);
  const runId = randomUUID();

  /**
   * Claim before dispatch, in one transaction. Between a batch's submission and its collection the
   * pull requests it covers are neither classified nor eligible — without a claim they read as
   * eligible and the next scheduled pass submits them a second time (design D11). A claim this run
   * then abandons is reclaimed after the run TTL.
   */
  await database.transaction((tx) =>
    claimForRun(
      tx,
      'classification',
      workspaceId,
      runId,
      classificationVersion(),
      eligible.map((input) => ({
        pullRequestId: input.pullRequestId,
        contentHash: contentHash(input),
      })),
      // Recorded on the claim so its expiry horizon describes this run rather than whatever
      // provider is configured when the claim is next read (design D14).
      deps.provider.dispatch,
    ),
  );

  let handle;
  try {
    handle = await startRun(database, workspaceId, deps.provider, {
      feature: 'classification',
      task: classificationTask(deps.provider.model),
      requests: eligible.map((input) => ({
        customId: input.pullRequestId,
        content: pullRequestContent(input),
      })),
      onResult: resultWriter(database, workspaceId, inputs, tally, meter),
      priority: CLASSIFICATION_JOB_PRIORITY,
    });
  } catch (error) {
    // Nothing was dispatched, so nothing is owed: the claims go back and these pull requests are
    // eligible again immediately rather than after the run TTL (spec: "the provider is
    // unavailable").
    await releaseRun(database, 'classification', workspaceId, runId);
    throw error;
  }
  await meter.flush();

  // A batching provider names the run only once it has accepted it, and the collecting job is
  // given that name and nothing else. The claims move to it so the collector can find them.
  if (handle.state === 'submitted') {
    await relabelRun(database, 'classification', workspaceId, runId, handle.runId);
  }

  await setPausedReason(database, 'classification', workspaceId, null);

  return {
    enqueued: eligible.length,
    batchId: handle.state === 'submitted' ? handle.runId : null,
    classified: tally.classified,
    failed: tally.failed,
    dropped: tally.dropped,
    pausedReason: null,
  };
}

export interface CollectOutcome {
  classified: number;
  failed: number;
  dropped: number;
  /** The batch has not finished; the collecting job re-enqueues itself. */
  pending: boolean;
}

/**
 * Ingest a finished batch. Only reached on a provider that batches — a synchronous run has
 * already written everything by the time it returns.
 */
export async function collectClassificationBatch(
  database: Database,
  workspaceId: string,
  batchId: string,
  deps: ClassifyDeps,
): Promise<CollectOutcome> {
  /**
   * The pull requests this run actually claimed, re-read as inputs — not whatever happens to be
   * eligible now. Rebuilding the map from a fresh eligibility query was how a delivered result
   * could find no input, be charged for, and then vanish: by the time a batch returns, everything
   * it covered is claimed and therefore *not* eligible.
   */
  const claimed = await claimedByRun(database, 'classification', workspaceId, batchId);
  const inputs = new Map(
    (
      await listEligible(database, workspaceId, {
        pullRequestIds: claimed,
        limit: Math.max(1, claimed.length),
        includeClaimedBy: batchId,
      })
    ).map((input) => [input.pullRequestId, input]),
  );
  const tally = { classified: 0, failed: 0, dropped: 0 };
  // Where a batch path's spend is actually charged: submitting paid nothing (design D11).
  const meter = ledgerMeter(database, 'classification', workspaceId);

  const { pending } = await collectRun(database, workspaceId, deps.provider, batchId, {
    feature: 'classification',
    onResult: resultWriter(database, workspaceId, inputs, tally, meter),
    priority: CLASSIFICATION_JOB_PRIORITY,
    poll: deps.poll,
  });
  await meter.flush();

  return { ...tally, pending };
}
