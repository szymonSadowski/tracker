'use client';

import { useEffect } from 'react';

/**
 * Nudges the job queue when a member opens a workspace page.
 *
 * On a deployment with no resident worker the queue only moves when something calls it, and a
 * scheduled trigger can be many minutes late. This makes the common case — someone is here,
 * looking at the thing they just turned on — move immediately.
 *
 * Fire and forget by design: nothing on the page depends on the outcome, a failure is silent
 * because the scheduled trigger remains the floor, and the response is never read. The endpoint
 * throttles itself in the database, so this firing on every navigation costs one request.
 */
export function QueueNudge() {
  useEffect(() => {
    const controller = new AbortController();
    void fetch('/api/jobs/nudge', {
      method: 'POST',
      signal: controller.signal,
      // The pass outlives this page view; the browser should not hold the navigation for it.
      keepalive: true,
    }).catch(() => undefined);
    return () => controller.abort();
  }, []);

  return null;
}
