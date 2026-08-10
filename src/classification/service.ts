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
import { collectRun, startRun } from '../ai/run';
import type { AiProvider } from '../ai/provider';
import { affordablePrefix, SpendMeter, usageCents } from '../ai/spend';
import type { Database } from '../db/driver';
import { pullRequestContent } from './prompt';
import { classificationTask, readOutcome } from './provider';
import {
  chargeClassificationSpend,
  listEligible,
  recordClassification,
  rollSpendPeriod,
  saveClassificationSettings,
} from './store';
import type { ClassificationInput } from './model';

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
  /** Set when the run declined to start; the reason is visible to owners. */
  pausedReason: string | null;
}

export interface ClassifyDeps {
  provider: AiProvider;
  batchSize?: number;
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
  tally: { classified: number; failed: number },
  meter: SpendMeter,
) {
  return async (raw: Parameters<typeof readOutcome>[0]) => {
    // Charged on delivery, at reported usage where the provider gives it, and before the input
    // lookup below: the provider did the work and billed for it whether or not the answer is still
    // one we can use. Charging at dispatch billed for batches that never returned, and billed the
    // whole eligible count rather than the requests actually built (design D11).
    await meter.charge(usageCents(raw.usage) ?? ESTIMATED_CENTS_PER_CLASSIFICATION);

    const outcome = readOutcome(raw);
    const input = inputs.get(outcome.customId);
    if (!input) return;

    await database.transaction((tx) =>
      recordClassification(
        tx,
        workspaceId,
        input,
        outcome.status === 'classified'
          ? {
              status: 'classified',
              workType: outcome.workType,
              confidence: outcome.confidence,
              rationale: outcome.rationale,
            }
          : { status: 'failed', reason: outcome.reason },
      ),
    );
    if (outcome.status === 'classified') tally.classified++;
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
  const idle = { enqueued: 0, batchId: null, classified: 0, failed: 0 };
  // A new period releases a workspace the previous period's bound paused (design D11).
  const settings = await rollSpendPeriod(database, workspaceId);
  if (!settings.enabled) {
    return { ...idle, pausedReason: 'Classification is disabled' };
  }

  const candidates = await listEligible(database, workspaceId, {
    limit: deps.batchSize ?? CLASSIFICATION_BATCH_SIZE,
  });
  if (candidates.length === 0) return { ...idle, pausedReason: null };

  // The shared gate (design R6, D11): the bound is enforced before any request is made, and it
  // takes the affordable prefix rather than refusing a chunk it has partial headroom for.
  const gate = affordablePrefix({
    eligible: candidates.length,
    estimateCentsPerItem: ESTIMATED_CENTS_PER_CLASSIFICATION,
    consumedCents: settings.spendConsumedCents,
    boundCents: settings.spendBoundCents,
  });
  if (gate.affordable === 0) {
    await saveClassificationSettings(database, workspaceId, { pausedReason: gate.pausedReason });
    return { ...idle, pausedReason: gate.pausedReason };
  }
  const eligible = candidates.slice(0, gate.affordable);

  const inputs = new Map(eligible.map((input) => [input.pullRequestId, input]));
  const tally = { classified: 0, failed: 0 };
  const meter = new SpendMeter((cents) => chargeClassificationSpend(database, workspaceId, cents));

  const handle = await startRun(database, workspaceId, deps.provider, {
    feature: 'classification',
    task: classificationTask(deps.provider.model),
    requests: eligible.map((input) => ({
      customId: input.pullRequestId,
      content: pullRequestContent(input),
    })),
    onResult: resultWriter(database, workspaceId, inputs, tally, meter),
    priority: CLASSIFICATION_JOB_PRIORITY,
  });
  await meter.flush();

  await saveClassificationSettings(database, workspaceId, { pausedReason: null });

  return {
    enqueued: eligible.length,
    batchId: handle.state === 'submitted' ? handle.runId : null,
    classified: tally.classified,
    failed: tally.failed,
    pausedReason: null,
  };
}

export interface CollectOutcome {
  classified: number;
  failed: number;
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
  const inputs = new Map(
    (await listEligible(database, workspaceId, { limit: CLASSIFICATION_BATCH_SIZE * 4 })).map(
      (input) => [input.pullRequestId, input],
    ),
  );
  const tally = { classified: 0, failed: 0 };
  // Where a batch path's spend is actually charged: submitting paid nothing (design D11).
  const meter = new SpendMeter((cents) => chargeClassificationSpend(database, workspaceId, cents));

  const { pending } = await collectRun(database, workspaceId, deps.provider, batchId, {
    feature: 'classification',
    onResult: resultWriter(database, workspaceId, inputs, tally, meter),
    priority: CLASSIFICATION_JOB_PRIORITY,
  });
  await meter.flush();

  return { ...tally, pending };
}
