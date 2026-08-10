'use server';

import { revalidatePath } from 'next/cache';
import { db } from '@/db/client';
import { AccessDeniedError } from '@/auth/access';
import { requireWorkspaceAccess } from '@/auth/current';
import { saveClassificationSettings } from '@/classification/store';
import { CLASSIFICATION_JOB_PRIORITY } from '@/classification/service';
import { INSIGHT_JOB_PRIORITY } from '@/insights/service';
import { enqueue } from '@/jobs/queue';
import { saveInsightSettings, overrideComplexity } from '@/insights/store';
import { MAX_COMPLEXITY_SCORE, MIN_COMPLEXITY_SCORE } from '@/insights/model';

/**
 * AI settings and corrections are owner-only, and the check happens here — on the server, in the
 * action — rather than in the component that renders the control (spec: auth-and-access-control,
 * ai-provider "A user submits an AI-related action").
 *
 * Note what these actions cannot do: they set a flag, a bound, or a score. There is no action here
 * that forwards caller-supplied text to the provider, so no browser can spend the deployment's AI
 * budget or use the tracker as an open model relay (design D10).
 */
async function requireOwner(workspaceId: string): Promise<void> {
  await requireWorkspaceAccess(workspaceId, { requireOwner: true });
}

function fail(error: unknown): never {
  if (error instanceof AccessDeniedError) throw new Error('Not found');
  throw error;
}

/**
 * Turn classification on or off.
 *
 * The only decision exposed is on or off. The spend bound and confidence threshold keep their
 * stored values — they are operational bounds, not a choice to put in front of an owner, and a
 * numeric field in a settings page is an invitation to get them wrong.
 *
 * Classification sends titles, descriptions, commit messages, changed paths, and line counts — no
 * file contents — so enabling it carries no source-transmission disclosure. That is the difference
 * between this control and the insight one below it.
 */
export async function toggleClassificationAction(
  workspaceId: string,
  enabled: boolean,
): Promise<void> {
  try {
    await requireOwner(workspaceId);
    await saveClassificationSettings(db(), workspaceId, {
      enabled,
      // Turning it back on clears a pause the previous bound caused; the next run decides afresh.
      pausedReason: null,
    });
    if (enabled) {
      await enqueue(db(), {
        workspaceId,
        type: 'workspace.classify_pull_requests',
        payload: {},
        dedupeKey: `classification:${workspaceId}`,
        priority: CLASSIFICATION_JOB_PRIORITY,
      });
    }
  } catch (error) {
    fail(error);
  }
  revalidatePath(`/w/${workspaceId}/settings`);
}

/**
 * Turn insights on or off.
 *
 * Turning them on is what starts sending diff content to the configured provider; the control that
 * submits this says so and names the provider (design R8). Turning them off stops every further
 * retrieval and transmission, and leaves stored insights visible.
 */
export async function toggleInsightsAction(workspaceId: string, enabled: boolean): Promise<void> {
  try {
    await requireOwner(workspaceId);
    await saveInsightSettings(db(), workspaceId, {
      enabled,
      // Clear any per-workspace bound left over from when this page exposed one. Nothing can set
      // it now, so a stale value would be a bound no owner could see or raise — and one set too
      // low pauses every run forever. Null hands the decision back to the deployment default.
      spendBoundCents: null,
      pausedReason: null,
    });
    // Start the work now rather than waiting for the next scheduled sweep. Turning a feature on
    // and seeing nothing happen for half an hour reads as broken, and the sweep's cadence is
    // about keeping up with ingestion, not about how fast a deliberate action should take effect.
    // The dedupe key means this collapses into any run already pending.
    if (enabled) {
      await enqueue(db(), {
        workspaceId,
        type: 'workspace.generate_insights',
        payload: {},
        dedupeKey: `insights:${workspaceId}`,
        priority: INSIGHT_JOB_PRIORITY,
      });
    }
  } catch (error) {
    fail(error);
  }
  revalidatePath(`/w/${workspaceId}/settings`);
}

/**
 * An owner sets a complexity score by hand. The band is recomputed from it, the insight is marked
 * human-corrected, and no later automatic run overwrites it.
 */
export async function overrideComplexityAction(
  workspaceId: string,
  formData: FormData,
): Promise<void> {
  try {
    const { session } = await requireWorkspaceAccess(workspaceId, { requireOwner: true });
    const score = Number.parseInt(String(formData.get('score') ?? ''), 10);
    if (
      Number.isNaN(score) ||
      score < MIN_COMPLEXITY_SCORE ||
      score > MAX_COMPLEXITY_SCORE
    ) {
      throw new Error(`Complexity must be between ${MIN_COMPLEXITY_SCORE} and ${MAX_COMPLEXITY_SCORE}`);
    }
    await overrideComplexity(
      db(),
      workspaceId,
      String(formData.get('pullRequestId')),
      score,
      session.user.id,
    );
  } catch (error) {
    fail(error);
  }
  revalidatePath(`/w/${workspaceId}/pulls`);
}
