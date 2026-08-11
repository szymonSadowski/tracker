/**
 * The repository sync lifecycle (design.md D3, spec: github-data-sync).
 *
 * These transitions used to be testable only by running a sync: they were thirteen one-`UPDATE`
 * mutators, and the rule about which could follow which lived in the order four runner modules
 * called them. What is asserted here is the machine itself.
 */
import { describe, expect, it } from 'vitest';
import { databaseFixture } from '../helpers/db';
import { seedRepository, seedWorkspace } from '../helpers/factories';
import {
  IllegalSyncTransition,
  recordBackfill,
  recordHistory,
  recordSync,
} from '../../src/repositories/lifecycle';
import { getRepository } from '../../src/repositories/store';

const db = databaseFixture();

async function repository(overrides: Record<string, unknown> = {}) {
  const workspace = await seedWorkspace(db());
  return seedRepository(db(), workspace.id, overrides);
}

const stateOf = async (id: string) => (await getRepository(db(), id))!;

describe('the backfill machine', () => {
  it('walks pending → in_progress → complete, recording the window as a coverage floor', async () => {
    const repo = await repository({ backfillState: 'pending' });
    const windowStart = new Date('2026-01-01T00:00:00Z');

    await recordBackfill(db(), repo.id, { kind: 'started', windowStart });
    expect((await stateOf(repo.id)).backfillState).toBe('in_progress');

    await recordBackfill(db(), repo.id, { kind: 'progressed', cursor: 'cursor-1' });
    await recordBackfill(db(), repo.id, { kind: 'completed' });

    const after = await stateOf(repo.id);
    expect(after.backfillState).toBe('complete');
    // The cursor is cleared and the window start becomes the coverage floor (design.md R4).
    expect(after.backfillCursor).toBeNull();
    expect(after.historyCoveredFrom).toEqual(windowStart);
  });

  it('refuses to complete a backfill that never started', async () => {
    const repo = await repository({ backfillState: 'complete' });

    await expect(recordBackfill(db(), repo.id, { kind: 'completed' })).rejects.toThrow(
      IllegalSyncTransition,
    );
  });

  it('ignores a cursor written by a pass that is no longer the one running', async () => {
    const repo = await repository({ backfillState: 'pending' });
    await recordBackfill(db(), repo.id, {
      kind: 'started',
      windowStart: new Date('2026-01-01T00:00:00Z'),
    });
    await recordBackfill(db(), repo.id, { kind: 'completed' });

    // An abandoned pass reporting progress must not reopen a finished backfill.
    await recordBackfill(db(), repo.id, { kind: 'progressed', cursor: 'stale' });

    const after = await stateOf(repo.id);
    expect(after.backfillState).toBe('complete');
    expect(after.backfillCursor).toBeNull();
  });

  it('lets a failed backfill start again', async () => {
    const repo = await repository({ backfillState: 'pending' });
    await recordBackfill(db(), repo.id, {
      kind: 'started',
      windowStart: new Date('2026-01-01T00:00:00Z'),
    });
    await recordBackfill(db(), repo.id, { kind: 'failed', error: 'GitHub went away' });
    expect((await stateOf(repo.id)).backfillState).toBe('failed');

    await recordBackfill(db(), repo.id, {
      kind: 'started',
      windowStart: new Date('2026-01-01T00:00:00Z'),
    });
    expect((await stateOf(repo.id)).backfillState).toBe('in_progress');
  });
});

describe('the history machine', () => {
  it('advances coverage only as far back as a completed page proves', async () => {
    const repo = await repository({ historyState: 'idle' });
    const requestedFrom = new Date('2025-01-01T00:00:00Z');

    await recordHistory(db(), repo.id, { kind: 'started', requestedFrom });
    await recordHistory(db(), repo.id, {
      kind: 'progressed',
      cursor: 'page-1',
      coveredFrom: new Date('2025-06-01T00:00:00Z'),
    });

    const midway = await stateOf(repo.id);
    expect(midway.historyState).toBe('running');
    // Not the date that was asked for — the date a page actually reached.
    expect(midway.historyCoveredFrom).toEqual(new Date('2025-06-01T00:00:00Z'));
  });

  it('never moves coverage later, only further back', async () => {
    const repo = await repository({
      historyState: 'idle',
      historyCoveredFrom: new Date('2025-03-01T00:00:00Z'),
    });

    await recordHistory(db(), repo.id, { kind: 'started', requestedFrom: null });
    await recordHistory(db(), repo.id, {
      kind: 'progressed',
      cursor: 'page-1',
      coveredFrom: new Date('2025-09-01T00:00:00Z'),
    });

    expect((await stateOf(repo.id)).historyCoveredFrom).toEqual(new Date('2025-03-01T00:00:00Z'));
  });

  it('keeps a paused walk resumable, and distinguishes it from a failed one', async () => {
    const repo = await repository({ historyState: 'idle' });
    await recordHistory(db(), repo.id, { kind: 'started', requestedFrom: null });
    await recordHistory(db(), repo.id, {
      kind: 'progressed',
      cursor: 'page-2',
      coveredFrom: new Date('2025-06-01T00:00:00Z'),
    });
    await recordHistory(db(), repo.id, { kind: 'paused' });

    const paused = await stateOf(repo.id);
    expect(paused.historyState).toBe('paused');
    // A pause clears itself: the cursor and the coverage it earned are still there to resume from.
    expect(paused.historyCursor).toBe('page-2');
    expect(paused.historyError).toBeNull();

    // And a paused walk resumes without a member touching anything.
    await recordHistory(db(), repo.id, { kind: 'started', requestedFrom: null });
    expect((await stateOf(repo.id)).historyState).toBe('running');
  });

  it('keeps the cursor when it stopped at the date asked for, and drops it at the true end', async () => {
    const stopped = await repository({ historyState: 'idle' });
    await recordHistory(db(), stopped.id, { kind: 'started', requestedFrom: null });
    await recordHistory(db(), stopped.id, {
      kind: 'progressed',
      cursor: 'page-3',
      coveredFrom: new Date('2025-06-01T00:00:00Z'),
    });
    await recordHistory(db(), stopped.id, { kind: 'completed', reachedEnd: false });

    const partial = await stateOf(stopped.id);
    expect(partial.historyState).toBe('complete');
    expect(partial.historyComplete).toBe(false);
    // A deeper request resumes here rather than re-walking.
    expect(partial.historyCursor).toBe('page-3');

    const walked = await repository({ historyState: 'idle' });
    await recordHistory(db(), walked.id, { kind: 'started', requestedFrom: null });
    await recordHistory(db(), walked.id, { kind: 'completed', reachedEnd: true });

    const full = await stateOf(walked.id);
    expect(full.historyComplete).toBe(true);
    expect(full.historyCursor).toBeNull();
  });

  it('refuses to pause or complete a walk that is not running', async () => {
    const repo = await repository({ historyState: 'idle' });

    await expect(recordHistory(db(), repo.id, { kind: 'paused' })).rejects.toThrow(
      IllegalSyncTransition,
    );
    await expect(
      recordHistory(db(), repo.id, { kind: 'completed', reachedEnd: true }),
    ).rejects.toThrow(IllegalSyncTransition);
  });
});

describe('incremental sync bookkeeping', () => {
  it('clears the error and the failure count on a success', async () => {
    const repo = await repository();
    await recordSync(db(), repo.id, { kind: 'failed', error: 'timeout' });
    await recordSync(db(), repo.id, { kind: 'failed', error: 'timeout again' });

    expect((await stateOf(repo.id)).consecutiveFailures).toBe(2);

    const syncedThrough = new Date('2026-04-01T00:00:00Z');
    await recordSync(db(), repo.id, { kind: 'succeeded', syncedThrough });

    const after = await stateOf(repo.id);
    expect(after.consecutiveFailures).toBe(0);
    expect(after.lastError).toBeNull();
    expect(after.syncedThrough).toEqual(syncedThrough);
  });
});
