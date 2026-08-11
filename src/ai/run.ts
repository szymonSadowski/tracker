/**
 * Starting and resuming a run (design D1).
 *
 * A feature says what it wants asked and what to do with each answer. It never learns whether the
 * configured provider batches, never branches on provider kind, and never awaits a model in a
 * request path — because every caller of `startRun` is a queued job.
 *
 * There used to be a `kind` union here, and a batch provider's second control flow ran through
 * every layer above it: two collect job types, two collect handlers, and a collect entry point per
 * feature. That is gone. A provider either answers in place or hands back a token, and a token is
 * the only thing this module does differently: it enqueues one `workspace.collect_ai_run` job that
 * comes back with it. One path, whichever provider is configured.
 *
 * Chunking is the feature's, not this module's: only the feature knows how to select its next unit
 * of work, and for insights the request content is diff text that must never be written down
 * (design D7, D8).
 */
import type { Database } from '../db/driver';
import { enqueue } from '../jobs/queue';
import type { AiFeature, AiOutcome, AiProvider, AiRequest, AiTask } from './provider';

/** How long a poll job waits before asking whether a deferred run has finished. */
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
  /** The provider's token on a deferred run; a local identifier otherwise. */
  runId: string;
  /** `submitted`: results land later. `completed`: every request has been through `onResult`. */
  state: 'submitted' | 'completed';
}

/**
 * Queue one poll of a deferred run.
 *
 * `poll` is in the dedupe key, and that is the whole point of it. Keying on `feature:token` alone
 * looks right — one chain per batch — but a poll that finds the batch unfinished enqueues its own
 * successor *while still running*, and a running job's key collapses anything enqueued against it
 * (`jobs/queue.ts`: `ON CONFLICT … state IN ('pending','running') DO NOTHING`). The successor
 * vanished, the job finished cleanly, and the batch was never collected again — every batch this
 * ever submitted was polled exactly once, seconds after submission, when no batch is ever ready.
 * `src/insights/service.ts` avoids the same trap for its own successor by keying on the run; this
 * is that fix, one attempt at a time.
 *
 * Collapse is still what the key is for: two workers racing the *same* poll dedupe as before.
 */
async function enqueueCollect(
  database: Database,
  workspaceId: string,
  feature: AiFeature,
  token: string,
  priority: number,
  poll: number,
  runAfter?: Date,
): Promise<void> {
  await enqueue(database, {
    workspaceId,
    type: 'workspace.collect_ai_run',
    payload: { feature, token, poll },
    dedupeKey: `${feature}:${token}:${poll}`,
    priority,
    runAfter,
  });
}

/**
 * Start a run over `spec.requests`. Returns once the work is either delivered or accepted — never
 * with a model call outstanding that nothing will collect.
 */
export async function startRun(
  database: Database,
  workspaceId: string,
  provider: AiProvider,
  spec: AiRunSpec,
): Promise<AiRunHandle> {
  if (spec.requests.length === 0) {
    return { runId: '', state: 'completed' };
  }

  const deferred = await provider.run(spec.task, spec.requests, spec.onResult);
  if (!deferred) {
    return { runId: `run:${spec.feature}:${Date.now()}`, state: 'completed' };
  }

  await enqueueCollect(database, workspaceId, spec.feature, deferred.token, spec.priority, 0);
  return { runId: deferred.token, state: 'submitted' };
}

export interface CollectOutcome {
  /** The run has not finished; the collect job has re-enqueued itself. */
  pending: boolean;
}

/**
 * Deliver a deferred run's results. Reached only from the collect job, and only for a provider
 * that deferred — one that answers in place has nothing outstanding by the time `startRun`
 * returns.
 */
export async function collectRun(
  database: Database,
  workspaceId: string,
  provider: AiProvider,
  token: string,
  spec: Pick<AiRunSpec, 'feature' | 'onResult' | 'priority'> & { poll?: number },
): Promise<CollectOutcome> {
  if (!provider.resume) {
    // The provider changed under a run that was already in flight. Nothing here can collect it;
    // the items it covered stay claimed until their claims expire, and are then eligible again.
    return { pending: false };
  }

  const { pending } = await provider.resume(token, spec.onResult);
  if (pending) {
    await enqueueCollect(
      database,
      workspaceId,
      spec.feature,
      token,
      spec.priority,
      (spec.poll ?? 0) + 1,
      new Date(Date.now() + BATCH_POLL_INTERVAL_MS),
    );
  }
  return { pending };
}
