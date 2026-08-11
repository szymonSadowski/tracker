/**
 * A repository's sync lifecycle (design.md D3, spec: github-data-sync).
 *
 * A repository moves through two state machines — its backfill and its history sync — and this
 * module owns both. It used to own neither: there were thirteen one-`UPDATE` mutators, each named
 * for the columns it set, and which transition could legally follow which existed only as the
 * order in which four runner modules happened to call them. Nothing could be asked "is that a
 * legal move", because nothing held the machine.
 *
 * So a runner reports *what happened* — a pass started, a page finished, a rate limit was hit, the
 * walk reached the repository's first pull request — and this module decides what that means for
 * the record. Two consequences worth stating, because both used to be prose in a comment beside
 * one of the mutators:
 *
 *   - **Coverage advances only when a page completes.** An interrupted pass never claims coverage
 *     it does not have, and coverage never moves later — only further back.
 *   - **Paused is not failed.** A rate limit pause resumes without member action; a failure does
 *     not clear itself.
 */
import type { Queryable } from '../db/driver';
import type { BackfillState, HistoryState } from './store';

/** The longest error text kept on a repository row. */
const MAX_ERROR_LENGTH = 2000;

export class IllegalSyncTransition extends Error {
  constructor(
    readonly machine: 'backfill' | 'history',
    readonly from: string,
    readonly to: string,
  ) {
    super(`A ${machine} cannot move from ${from} to ${to}`);
    this.name = 'IllegalSyncTransition';
  }
}

/**
 * What a backfill run reports.
 *
 * `progressed` carries no state change: a cursor is bookkeeping within `in_progress`, and writing
 * it must not be able to resurrect a backfill that has completed.
 */
export type BackfillEvent =
  | { kind: 'started'; windowStart: Date }
  | { kind: 'progressed'; cursor: string | null }
  | { kind: 'completed' }
  | { kind: 'failed'; error: string };

export type HistoryEvent =
  | { kind: 'started'; requestedFrom: Date | null }
  | { kind: 'progressed'; cursor: string | null; coveredFrom: Date | null }
  | {
      kind: 'completed';
      /**
       * The walk reached the repository's first pull request, after which no later request can
       * find more — as opposed to stopping at the date that was asked for, which keeps its cursor
       * so a deeper request resumes there rather than re-walking (spec: "a subsequent request for
       * an earlier date extends coverage").
       */
      reachedEnd: boolean;
      coveredFrom?: Date | null;
    }
  | { kind: 'paused' }
  | { kind: 'failed'; error: string };

/** What one incremental pass reports. It has no state of its own — only success bookkeeping. */
export type SyncEvent =
  | { kind: 'succeeded'; syncedThrough: Date }
  | { kind: 'failed'; error: string };

/**
 * Which state each event moves the machine into, and which states it may be moved from.
 *
 * A backfill may restart from `failed` or from `complete` — a repository re-added to scope walks
 * again — but never from `in_progress`, which would give two passes one cursor.
 */
const BACKFILL_TARGETS: Record<
  Exclude<BackfillEvent['kind'], 'progressed'>,
  { to: BackfillState; from: readonly BackfillState[] }
> = {
  started: { to: 'in_progress', from: ['pending', 'failed', 'complete', 'in_progress'] },
  completed: { to: 'complete', from: ['in_progress', 'pending'] },
  failed: { to: 'failed', from: ['pending', 'in_progress'] },
};

/**
 * `paused` and `running` cycle: a pass that stops for a rate limit is resumed by the next one.
 * Nothing moves out of `complete` except a new request, which arrives as `started`.
 */
const HISTORY_TARGETS: Record<
  Exclude<HistoryEvent['kind'], 'progressed'>,
  { to: HistoryState; from: readonly HistoryState[] }
> = {
  started: { to: 'running', from: ['idle', 'paused', 'complete', 'failed', 'running'] },
  completed: { to: 'complete', from: ['running'] },
  paused: { to: 'paused', from: ['running'] },
  failed: { to: 'failed', from: ['running', 'paused'] },
};

async function currentStates(
  db: Queryable,
  repositoryId: string,
): Promise<{ backfill: BackfillState; history: HistoryState } | undefined> {
  const { rows } = await db.query<{ backfill_state: BackfillState; history_state: HistoryState }>(
    'SELECT backfill_state, history_state FROM repositories WHERE id = $1',
    [repositoryId],
  );
  const row = rows[0];
  return row ? { backfill: row.backfill_state, history: row.history_state } : undefined;
}

/** Record what a backfill pass did. */
export async function recordBackfill(
  db: Queryable,
  repositoryId: string,
  event: BackfillEvent,
): Promise<void> {
  if (event.kind === 'progressed') {
    // Guarded on the state rather than trusting the caller's ordering: a late cursor write from an
    // abandoned pass must not reopen a backfill that has since completed.
    await db.query(
      `UPDATE repositories SET backfill_cursor = $2, updated_at = now()
        WHERE id = $1 AND backfill_state = 'in_progress'`,
      [repositoryId, event.cursor],
    );
    return;
  }

  const states = await currentStates(db, repositoryId);
  if (!states) return;
  const target = BACKFILL_TARGETS[event.kind];
  if (!target.from.includes(states.backfill)) {
    throw new IllegalSyncTransition('backfill', states.backfill, target.to);
  }

  switch (event.kind) {
    case 'started':
      // `COALESCE` so a resumed backfill keeps the window and the start time it began with.
      await db.query(
        `UPDATE repositories
            SET backfill_state = 'in_progress',
                backfill_window_start = COALESCE(backfill_window_start, $2),
                backfill_started_at = COALESCE(backfill_started_at, now()),
                updated_at = now()
          WHERE id = $1`,
        [repositoryId, event.windowStart],
      );
      return;
    case 'completed':
      /**
       * A finished backfill has ingested everything updated inside its window, and a pull request
       * created after the window opened must have been updated since — so the window start is also
       * a true coverage floor, and recording it is what lets a surface describe a new repository's
       * depth (design.md D3, R4).
       */
      await db.query(
        `UPDATE repositories
            SET backfill_state = 'complete', backfill_completed_at = now(), backfill_cursor = NULL,
                history_covered_from = LEAST(history_covered_from, backfill_window_start),
                updated_at = now()
          WHERE id = $1`,
        [repositoryId],
      );
      return;
    case 'failed':
      await db.query(
        `UPDATE repositories
            SET backfill_state = 'failed', last_error = $2, updated_at = now()
          WHERE id = $1`,
        [repositoryId, event.error.slice(0, MAX_ERROR_LENGTH)],
      );
      return;
  }
}

/** Record what a history sync pass did. */
export async function recordHistory(
  db: Queryable,
  repositoryId: string,
  event: HistoryEvent,
): Promise<void> {
  if (event.kind === 'progressed') {
    /**
     * Cursor and coverage move together: the cursor is only meaningful alongside the point it
     * proves is covered. Coverage never moves later — `LEAST` ignores a NULL column, so the first
     * page of a repository with no recorded coverage sets it.
     */
    await db.query(
      `UPDATE repositories
          SET history_cursor = $2,
              history_covered_from = LEAST(history_covered_from, $3::timestamptz),
              updated_at = now()
        WHERE id = $1 AND history_state = 'running'`,
      [repositoryId, event.cursor, event.coveredFrom],
    );
    return;
  }

  const states = await currentStates(db, repositoryId);
  if (!states) return;
  const target = HISTORY_TARGETS[event.kind];
  if (!target.from.includes(states.history)) {
    throw new IllegalSyncTransition('history', states.history, target.to);
  }

  switch (event.kind) {
    case 'started':
      await db.query(
        `UPDATE repositories
            SET history_state = 'running', history_requested_from = $2, history_error = NULL,
                updated_at = now()
          WHERE id = $1`,
        [repositoryId, event.requestedFrom],
      );
      return;
    case 'completed':
      await db.query(
        `UPDATE repositories
            SET history_state = 'complete',
                history_complete = history_complete OR $2,
                history_cursor = CASE WHEN $2 THEN NULL ELSE history_cursor END,
                history_covered_from = LEAST(history_covered_from, $3::timestamptz),
                history_requested_from = NULL,
                history_error = NULL,
                updated_at = now()
          WHERE id = $1`,
        [repositoryId, event.reachedEnd, event.coveredFrom ?? null],
      );
      return;
    case 'paused':
      // Distinct from failure, and resumes without member action (design.md D5). The cursor and
      // the coverage the pass earned are left exactly as `progressed` wrote them.
      await db.query(
        `UPDATE repositories SET history_state = 'paused', updated_at = now() WHERE id = $1`,
        [repositoryId],
      );
      return;
    case 'failed':
      await db.query(
        `UPDATE repositories
            SET history_state = 'failed', history_error = $2, updated_at = now()
          WHERE id = $1`,
        [repositoryId, event.error.slice(0, MAX_ERROR_LENGTH)],
      );
      return;
  }
}

/** Record the outcome of one incremental pass. */
export async function recordSync(
  db: Queryable,
  repositoryId: string,
  event: SyncEvent,
): Promise<void> {
  if (event.kind === 'succeeded') {
    await db.query(
      `UPDATE repositories
          SET last_sync_at = now(), last_success_at = now(), last_error = NULL,
              consecutive_failures = 0, synced_through = $2, updated_at = now()
        WHERE id = $1`,
      [repositoryId, event.syncedThrough],
    );
    return;
  }
  await db.query(
    `UPDATE repositories
        SET last_sync_at = now(), last_failure_at = now(), last_error = $2,
            consecutive_failures = consecutive_failures + 1, updated_at = now()
      WHERE id = $1`,
    [repositoryId, event.error.slice(0, MAX_ERROR_LENGTH)],
  );
}
