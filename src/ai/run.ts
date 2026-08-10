/**
 * The one place the batch/synchronous difference lives (design D1).
 *
 * A feature says what it wants asked and what to do with each answer. It never learns whether the
 * configured provider batches, never branches on provider kind, and never awaits a model in a
 * request path — because every caller of `startRun` is a queued job.
 *
 * - **Batch provider:** submit, enqueue the feature's collect job, return. Results land later.
 * - **Sync provider:** run this chunk here, inside the job that is already background work, at the
 *   configured concurrency, handing each result to `onResult` the moment it arrives. Nothing is
 *   held between jobs — the feature's results table *is* the durable store, so a worker that dies
 *   mid-chunk loses only the items that had not completed, and they stay eligible.
 *
 * Chunking is the feature's, not this module's: only the feature knows how to select its next
 * unit of work, and for insights the request content is diff text that must never be written down
 * (design D7, D8).
 */
import type { Database } from '../db/driver';
import { enqueue } from '../jobs/queue';
import type { JobType } from '../jobs/types';
import type { AiFeature, AiOutcome, AiProvider, AiRequest, AiTask } from './provider';

/** How each feature's batch results are collected. Batch providers only. */
const COLLECT_JOB: Record<AiFeature, Extract<JobType, `workspace.collect_${string}`>> = {
  classification: 'workspace.collect_classifications',
  insights: 'workspace.collect_insights',
};

/** How long a poll job waits before asking whether a batch has ended. */
export const BATCH_POLL_INTERVAL_MS = 5 * 60_000;

export interface AiRunSpec {
  feature: AiFeature;
  task: AiTask;
  requests: readonly AiRequest[];
  /** Called per item as results land, so a partial run is still a run that stored something. */
  onResult(outcome: AiOutcome): Promise<void>;
  /** Queue priority for any follow-up work the run needs. */
  priority: number;
}

export interface AiRunHandle {
  /** The batch id on a batch provider; a local identifier on a sync one. */
  runId: string;
  /** `submitted`: results land later. `completed`: every request has been through `onResult`. */
  state: 'submitted' | 'completed';
  /** How many results reached `onResult` before this call returned. */
  delivered: number;
}

/**
 * Start a run over `spec.requests`. Returns once the work is either scheduled (batch) or done
 * (sync) — never with a model call outstanding that nothing will collect.
 */
export async function startRun(
  database: Database,
  workspaceId: string,
  provider: AiProvider,
  spec: AiRunSpec,
): Promise<AiRunHandle> {
  if (spec.requests.length === 0) {
    return { runId: '', state: 'completed', delivered: 0 };
  }

  if (provider.kind === 'batch') {
    const { batchId } = await provider.submit(spec.task, spec.requests);
    await enqueue(database, {
      workspaceId,
      type: COLLECT_JOB[spec.feature],
      payload: { batchId },
      dedupeKey: `${spec.feature}:${batchId}`,
      priority: spec.priority,
    });
    return { runId: batchId, state: 'submitted', delivered: 0 };
  }

  let delivered = 0;
  await provider.run(spec.task, spec.requests, async (outcome) => {
    await spec.onResult(outcome);
    delivered++;
  });
  return { runId: `sync:${spec.feature}:${Date.now()}`, state: 'completed', delivered };
}

export interface CollectOutcome {
  delivered: number;
  /** The batch has not finished; the collect job has re-enqueued itself. */
  pending: boolean;
}

/**
 * Drain a finished batch. Called only from a feature's collect job, and only ever reached on a
 * batch provider — a sync run has no results left outstanding by the time `startRun` returns.
 */
export async function collectRun(
  database: Database,
  workspaceId: string,
  provider: AiProvider,
  batchId: string,
  spec: Pick<AiRunSpec, 'feature' | 'onResult' | 'priority'>,
): Promise<CollectOutcome> {
  if (provider.kind !== 'batch') {
    // The provider changed under a batch that was already in flight. Nothing here can collect it;
    // the items it covered are simply still eligible.
    return { delivered: 0, pending: false };
  }

  if (!(await provider.ended(batchId))) {
    await enqueue(database, {
      workspaceId,
      type: COLLECT_JOB[spec.feature],
      payload: { batchId },
      dedupeKey: `${spec.feature}:${batchId}`,
      priority: spec.priority,
      runAfter: new Date(Date.now() + BATCH_POLL_INTERVAL_MS),
    });
    return { delivered: 0, pending: true };
  }

  let delivered = 0;
  for (const outcome of await provider.results(batchId)) {
    await spec.onResult(outcome);
    delivered++;
  }
  return { delivered, pending: false };
}
