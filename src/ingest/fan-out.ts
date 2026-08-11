/**
 * Scheduled work, one job per repository (design.md D11).
 *
 * `workspace.schedule_syncs` fans out into per-repository jobs, and every kind of scheduled sync
 * fans out the same way: list the workspace's in-scope repositories, decide which of them are
 * eligible, and enqueue one dedupe-keyed job each inside a single transaction.
 *
 * That eligibility rule used to be written out once per sync kind, which is how the three copies
 * came to disagree. It is stated here instead, once:
 *
 *   **A repository is eligible for scheduled work when its backfill is complete.** Until then its
 *   history is still arriving, and a sync of a partial repository competes with the backfill that
 *   is filling it.
 *
 * A kind that genuinely needs to run during backfill says so with `duringBackfill`, and the reason
 * it gives is the record of why the exception exists — the previous arrangement had one kind
 * silently omitting the check with nothing to say whether that was deliberate.
 */
import type { Database, Queryable } from '../db/driver';
import { enqueue } from '../jobs/queue';
import type { JobPayloads, JobType } from '../jobs/types';
import { listRepositories, type RepositoryRecord } from '../repositories/store';

export interface RepositoryFanOut<T extends JobType> {
  type: T;
  /**
   * The dedupe key is `${keyPrefix}:${repositoryId}`. A key collides while a job is pending *or*
   * running, so a schedule that fires while the previous run is still working adds nothing.
   */
  keyPrefix: string;
  priority?: number;
  /**
   * The payload for one repository, or `undefined` to skip it. Runs inside the fan-out's
   * transaction, so a kind that needs to ask the database whether there is anything to do — the
   * file fill-in asks whether any pull request still lacks file data — can do so here.
   */
  payload: (
    repository: RepositoryRecord,
    tx: Queryable,
  ) => Promise<JobPayloads[T] | undefined> | JobPayloads[T] | undefined;
  /**
   * Why this kind runs before a repository's backfill is complete. Present means the eligibility
   * rule above is deliberately waived; absent means it applies.
   */
  duringBackfill?: string;
}

/** Enqueue one job per eligible in-scope repository. Returns how many were created. */
export async function fanOutToRepositories<T extends JobType>(
  database: Database,
  workspaceId: string,
  task: RepositoryFanOut<T>,
): Promise<number> {
  return database.transaction(async (tx) => {
    const repositories = await listRepositories(tx, workspaceId, { inScopeOnly: true });
    let enqueued = 0;
    for (const repository of repositories) {
      if (!task.duringBackfill && repository.backfillState !== 'complete') continue;

      const payload = await task.payload(repository, tx);
      if (payload === undefined) continue;

      const job = await enqueue(tx, {
        workspaceId,
        type: task.type,
        payload,
        dedupeKey: `${task.keyPrefix}:${repository.id}`,
        priority: task.priority,
      });
      if (job) enqueued++;
    }
    return enqueued;
  });
}
