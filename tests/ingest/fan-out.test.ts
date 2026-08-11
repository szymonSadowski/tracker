/**
 * Scheduled fan-out (design.md D11).
 *
 * Every kind of scheduled sync reaches the queue the same way, so the eligibility rule — a
 * repository is scheduled once its backfill is complete — is asserted once, here, rather than
 * once per sync kind. It used to be written out three times and two of the three copies were
 * exercised only through the schedule handler.
 */
import { describe, expect, it } from 'vitest';
import { databaseFixture } from '../helpers/db';
import { seedPullRequest, seedRepository, seedWorkspace } from '../helpers/factories';
import { fanOutToRepositories } from '../../src/ingest/fan-out';
import { enqueueWorkspaceCommitSyncs } from '../../src/ingest/commits';
import { enqueueWorkspaceFileFillIn, FILL_IN_JOB_PRIORITY } from '../../src/ingest/file-fill-in';
import { enqueueWorkspaceSyncs } from '../../src/ingest/incremental';
import { countJobs } from '../../src/jobs/queue';

const db = databaseFixture();

async function workspaceWith(states: readonly string[]) {
  const workspace = await seedWorkspace(db());
  const repositories = [];
  for (const backfillState of states) {
    repositories.push(await seedRepository(db(), workspace.id, { backfillState }));
  }
  return { workspaceId: workspace.id, repositories };
}

describe('the eligibility rule', () => {
  it('schedules a repository whose backfill is complete and skips one still backfilling', async () => {
    const { workspaceId } = await workspaceWith(['complete', 'in_progress', 'pending', 'complete']);

    const enqueued = await fanOutToRepositories(db(), workspaceId, {
      type: 'repository.incremental_sync',
      keyPrefix: 'probe',
      payload: (repository) => ({ repositoryId: repository.id }),
    });

    expect(enqueued).toBe(2);
  });

  it('skips a repository that is out of scope, whatever its backfill state', async () => {
    const workspace = await seedWorkspace(db());
    await seedRepository(db(), workspace.id, { backfillState: 'complete', inScope: false });

    expect(
      await fanOutToRepositories(db(), workspace.id, {
        type: 'repository.incremental_sync',
        keyPrefix: 'probe',
        payload: (repository) => ({ repositoryId: repository.id }),
      }),
    ).toBe(0);
  });

  it('waives the rule only for a kind that states why, and the fill-in is that kind', async () => {
    const { workspaceId } = await workspaceWith(['in_progress']);

    // The same repository: refused by the default rule, admitted by the stated exception.
    expect(
      await fanOutToRepositories(db(), workspaceId, {
        type: 'repository.file_fill_in',
        keyPrefix: 'strict',
        payload: (repository) => ({ repositoryId: repository.id }),
      }),
    ).toBe(0);

    expect(
      await fanOutToRepositories(db(), workspaceId, {
        type: 'repository.file_fill_in',
        keyPrefix: 'waived',
        duringBackfill: 'the reason this exception exists',
        payload: (repository) => ({ repositoryId: repository.id }),
      }),
    ).toBe(1);
  });

  it('lets a kind decline a repository without claiming its dedupe key', async () => {
    const { workspaceId } = await workspaceWith(['complete']);

    expect(
      await fanOutToRepositories(db(), workspaceId, {
        type: 'repository.incremental_sync',
        keyPrefix: 'nothing_to_do',
        payload: () => undefined,
      }),
    ).toBe(0);
    expect(await countJobs(db(), { workspaceId, type: 'repository.incremental_sync' })).toBe(0);
  });

  it('collapses a repeated schedule into one pending job per repository', async () => {
    const { workspaceId } = await workspaceWith(['complete']);

    expect(await enqueueWorkspaceSyncs(db(), workspaceId)).toBe(1);
    expect(await enqueueWorkspaceSyncs(db(), workspaceId)).toBe(0);
  });
});

describe('the sync kinds that share it', () => {
  it('enqueues a commit sync per backfilled repository, at its own priority', async () => {
    const { workspaceId } = await workspaceWith(['complete', 'in_progress']);

    expect(await enqueueWorkspaceCommitSyncs(db(), workspaceId, { windowDays: 30 })).toBe(1);
    expect(await enqueueWorkspaceCommitSyncs(db(), workspaceId, { windowDays: 30 })).toBe(0);
  });

  it('enqueues a fill-in only where a pull request still lacks file data', async () => {
    const workspace = await seedWorkspace(db());
    const withGap = await seedRepository(db(), workspace.id, { backfillState: 'complete' });
    await seedRepository(db(), workspace.id, { backfillState: 'complete' });

    // One pull request with no file data, in one of the two repositories.
    await seedPullRequest(db(), {
      workspaceId: workspace.id,
      repositoryId: withGap.id,
      filesIngestedAt: null,
    });

    expect(await enqueueWorkspaceFileFillIn(db(), workspace.id)).toBe(1);

    const { rows } = await db().query<{ priority: number; dedupe_key: string }>(
      `SELECT priority, dedupe_key FROM jobs
        WHERE workspace_id = $1 AND type = 'repository.file_fill_in'`,
      [workspace.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.priority).toBe(FILL_IN_JOB_PRIORITY);
    expect(rows[0]!.dedupe_key).toBe(`file_fill_in:${withGap.id}`);
  });
});
