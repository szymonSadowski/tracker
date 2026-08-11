'use server';

import { revalidatePath } from 'next/cache';
import { db } from '@/db/client';
import { AccessDeniedError } from '@/auth/access';
import { requireWorkspaceAccess } from '@/auth/current';
import {
  correctComplexity,
  setClassificationEnabled,
  setInsightsEnabled,
} from '@/surfaces/ai-actions';

/**
 * The AI settings actions, as adapters.
 *
 * Each one resolves who is asking and delegates. Owner-only, what enabling a feature does and does
 * not start, and the bounds on a correction all live in `surfaces/ai-actions` — callable, and
 * therefore assertable, which they were not while they lived in this file.
 */
function fail(error: unknown): never {
  if (error instanceof AccessDeniedError) throw new Error('Not found');
  throw error;
}

export async function toggleClassificationAction(
  workspaceId: string,
  enabled: boolean,
): Promise<void> {
  try {
    const { access } = await requireWorkspaceAccess(workspaceId, { requireOwner: true });
    await setClassificationEnabled(db(), access, enabled);
  } catch (error) {
    fail(error);
  }
  revalidatePath(`/w/${workspaceId}/settings`);
}

export async function toggleInsightsAction(workspaceId: string, enabled: boolean): Promise<void> {
  try {
    const { access } = await requireWorkspaceAccess(workspaceId, { requireOwner: true });
    await setInsightsEnabled(db(), access, enabled);
  } catch (error) {
    fail(error);
  }
  revalidatePath(`/w/${workspaceId}/settings`);
}

export async function overrideComplexityAction(
  workspaceId: string,
  formData: FormData,
): Promise<void> {
  try {
    const { access, session } = await requireWorkspaceAccess(workspaceId, { requireOwner: true });
    await correctComplexity(db(), access, {
      pullRequestId: String(formData.get('pullRequestId')),
      score: Number.parseInt(String(formData.get('score') ?? ''), 10),
      correctedBy: session.user.id,
    });
  } catch (error) {
    fail(error);
  }
  revalidatePath(`/w/${workspaceId}/pulls`);
}
