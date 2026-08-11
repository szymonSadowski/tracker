'use server';

import { revalidatePath } from 'next/cache';
import { db } from '@/db/client';
import { AccessDeniedError } from '@/auth/access';
import { requireWorkspaceAccess } from '@/auth/current';
import { requestInsightFor } from '@/surfaces/ai-actions';

/**
 * Ask for a pull request to be analyzed (design D12).
 *
 * This file is the adapter and nothing else: resolve who is asking, delegate, revalidate. What may
 * be asked, by whom, and what happens to a pull request the caller cannot see are all in
 * `surfaces/ai-actions`, where they are a function a test can call rather than a rule that could
 * only be checked by reading this file as text.
 *
 * It returns nothing, because a plain `<form action>` discards a return value and the page is a
 * server component with no client state to put one in. What a refusal needs to be *visible* is
 * already stored: a spend refusal writes the pause the list reads back. `requestInsightFor` is
 * where the outcome is a value, and is what tests and any future caller use.
 */
export async function requestInsightAction(
  workspaceId: string,
  formData: FormData,
): Promise<void> {
  const pullRequestId = String(formData.get('pullRequestId') ?? '');
  try {
    const { access, session } = await requireWorkspaceAccess(workspaceId);
    await requestInsightFor(db(), access, { pullRequestId, requestedBy: session.user.id });
    revalidatePath(`/w/${workspaceId}/pulls`);
  } catch (error) {
    if (error instanceof AccessDeniedError) throw new Error('Not found');
    throw error;
  }
}
