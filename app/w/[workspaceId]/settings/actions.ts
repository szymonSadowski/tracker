'use server';

import { revalidatePath } from 'next/cache';
import { db } from '@/db/client';
import { AccessDeniedError } from '@/auth/access';
import { requireWorkspaceAccess } from '@/auth/current';
import { saveClassificationSettings } from '@/classification/store';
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

/** A bound in cents from a form field: blank means unbounded, never zero. */
function spendBound(raw: FormDataEntryValue | null): number | null {
  const value = String(raw ?? '').trim();
  if (value === '') return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isNaN(parsed) ? null : Math.max(0, parsed);
}

/**
 * Turn classification on or off, and set its spend bound and confidence threshold.
 *
 * Classification sends titles, descriptions, commit messages, changed paths, and line counts — no
 * file contents — so enabling it carries no source-transmission disclosure. That is the difference
 * between this control and the insight one below it, and it is why they are separate forms rather
 * than one "enable AI" switch.
 */
export async function saveClassificationSettingsAction(
  workspaceId: string,
  formData: FormData,
): Promise<void> {
  try {
    await requireOwner(workspaceId);
    const threshold = Number.parseFloat(String(formData.get('confidenceThreshold') ?? ''));
    await saveClassificationSettings(db(), workspaceId, {
      enabled: formData.get('enabled') === 'on',
      spendBoundCents: spendBound(formData.get('spendBoundCents')),
      // Below the threshold a classification is stored and shown on the pull request, but counts
      // as unclassified for the ratios. Out-of-range input keeps the stored value.
      ...(Number.isNaN(threshold) || threshold < 0 || threshold > 1
        ? {}
        : { confidenceThreshold: threshold }),
      // Changing the settings clears a pause the previous bound caused; the next run decides
      // afresh rather than staying paused against a bound that no longer applies.
      pausedReason: null,
    });
  } catch (error) {
    fail(error);
  }
  revalidatePath(`/w/${workspaceId}/settings`);
}

/**
 * Turn insights on or off, and set the spend bound.
 *
 * Turning them on is what starts sending diff content to the configured provider; the control
 * that submits this form says so and names the provider (design R8). Turning them off stops every
 * further retrieval and transmission, and leaves stored insights visible.
 */
export async function saveInsightSettingsAction(
  workspaceId: string,
  formData: FormData,
): Promise<void> {
  try {
    await requireOwner(workspaceId);
    await saveInsightSettings(db(), workspaceId, {
      enabled: formData.get('enabled') === 'on',
      spendBoundCents: spendBound(formData.get('spendBoundCents')),
      // Changing the settings clears a pause the previous bound caused; the next run decides
      // afresh rather than staying paused against a bound that no longer applies.
      pausedReason: null,
    });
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
