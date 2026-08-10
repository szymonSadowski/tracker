import { NextResponse } from 'next/server';
import { requireSession } from '@/auth/current';
import { AccessDeniedError } from '@/auth/access';
import { jobDefaults } from '@/config/env';
import { executionDb } from '@/db/client';
import { runDrain } from '@/jobs/drain';
import { handlers } from '@/jobs/handlers/index';
import { claimThrottleTick, defaultScheduledTasks } from '@/jobs/scheduler';

/**
 * The request-driven execution trigger.
 *
 * On a deployment with no resident worker, the queue only moves when something calls it. The
 * scheduled trigger is the floor; this is what makes the product feel alive while someone is
 * using it — turn a feature on, and the work starts within seconds rather than at the next tick.
 *
 * Three properties, each deliberate:
 *
 * - **A session, not the drain secret.** This acts on behalf of a signed-in member, so it is
 *   authenticated the way every other member action is. It is not the scheduled trigger and does
 *   not share its credential.
 * - **It accepts nothing.** No body, no parameters. Like `/api/jobs/drain`, there is no workspace,
 *   repository, or job a caller could name — so a member cannot aim it, only nudge it.
 * - **It is throttled in the database.** Without that, every navigation by every member would
 *   start a pass, and a pass can spend AI budget. The claim is the scheduler's own row lock, so
 *   the throttle holds across instances rather than per process.
 */
export const dynamic = 'force-dynamic';

/** The same ceiling the scheduled trigger runs under; the drain's reserve keeps a pass inside it. */
export const maxDuration = 300;

/** At most one request-driven pass a minute, however many people are looking. */
export const NUDGE_THROTTLE_SECONDS = 60;

export async function POST() {
  try {
    await requireSession();
  } catch (error) {
    // Same shape as every other unauthenticated surface: absent, not forbidden.
    if (error instanceof AccessDeniedError) {
      return NextResponse.json({ error: 'Not found' }, { status: 404 });
    }
    throw error;
  }

  const database = executionDb();
  if (!(await claimThrottleTick(database, 'drain.nudge', NUDGE_THROTTLE_SECONDS))) {
    // Someone else nudged recently. Not an error — the queue is already being attended to.
    return NextResponse.json({ skipped: 'throttled' });
  }

  const jobs = jobDefaults();
  const result = await runDrain(database, handlers, {
    budgetMs: jobs.drainBudgetMs,
    reserveMs: jobs.drainReserveMs,
    scheduledTasks: defaultScheduledTasks(),
    log: (message, fields) => console.log(JSON.stringify({ message, ...fields })),
  });

  return NextResponse.json(result);
}
