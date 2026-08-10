/**
 * The request-driven execution trigger (spec: job-execution).
 *
 * The scheduled trigger is the floor; this is what moves the queue while a member is looking at
 * the thing they just turned on. What matters is that it cannot be aimed and cannot stampede.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { databaseFixture } from '../helpers/db';
import { claimThrottleTick } from '../../src/jobs/scheduler';

const db = databaseFixture();

describe('the nudge throttle', () => {
  it('grants the first claim and refuses the rest inside the interval', async () => {
    expect(await claimThrottleTick(db(), 'drain.nudge', 60)).toBe(true);
    expect(await claimThrottleTick(db(), 'drain.nudge', 60)).toBe(false);
    expect(await claimThrottleTick(db(), 'drain.nudge', 60)).toBe(false);
  });

  it('grants again once the interval has passed', async () => {
    expect(await claimThrottleTick(db(), 'drain.nudge', 60)).toBe(true);

    // The throttle is a row, not a timer, so a test can move it rather than wait.
    await db().query(
      "UPDATE scheduled_tasks SET next_run_at = now() - interval '1 second' WHERE name = 'drain.nudge'",
    );

    expect(await claimThrottleTick(db(), 'drain.nudge', 60)).toBe(true);
  });

  it('holds across concurrent callers, not just sequential ones', async () => {
    const claims = await Promise.all(
      Array.from({ length: 8 }, () => claimThrottleTick(db(), 'drain.nudge', 60)),
    );

    // Exactly one pass runs however many people opened a page at once.
    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  it('keeps its own throttle separate from the scheduler’s tasks', async () => {
    expect(await claimThrottleTick(db(), 'drain.nudge', 60)).toBe(true);

    // A different name is a different throttle; nudging must not consume a sync tick.
    expect(await claimThrottleTick(db(), 'sync.workspaces', 900)).toBe(true);
  });
});

describe('the nudge endpoint', () => {
  const route = readFileSync('app/api/jobs/nudge/route.ts', 'utf8');

  it('authenticates with a session rather than the drain secret', () => {
    expect(route).toContain('requireSession');
    // It must not read, accept, or compare the scheduled trigger's credential.
    expect(route).not.toContain('drainSecret');
    expect(route).not.toContain('authorization');
  });

  it('accepts nothing from its caller, so a member can nudge but not aim', () => {
    // No parameter of any kind reaches runDrain — same property the scheduled trigger relies on.
    expect(route).toMatch(/export async function POST\(\)/);
    expect(route).not.toContain('request.json');
    expect(route).not.toContain('searchParams');
  });

  it('throttles before draining', () => {
    const throttleAt = route.indexOf('claimThrottleTick');
    const drainAt = route.indexOf('runDrain(');
    expect(throttleAt).toBeGreaterThan(-1);
    expect(drainAt).toBeGreaterThan(throttleAt);
  });

  it('answers an unauthenticated caller as absent rather than forbidden', () => {
    expect(route).toContain('404');
  });
});
