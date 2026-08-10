'use server';

import { revalidatePath } from 'next/cache';
import { db } from '@/db/client';
import { AccessDeniedError, assertRepositoryVisible } from '@/auth/access';
import { requireWorkspaceAccess } from '@/auth/current';
import { requestInsight } from '@/insights/request';

/**
 * Ask for a pull request to be analyzed (design D12).
 *
 * Any member who can read the repository may ask — the person reading the list is the person who
 * wants the glance, and routing that through an owner would defeat the feature. What keeps that
 * from being a hole in D10 is the shape of what can be asked: the only thing this action accepts is
 * a pull request id, and the only content that can reach the provider is a diff already in scope
 * for that member. There is no path here for caller-supplied text, so the tracker cannot be used as
 * an open model relay.
 *
 * The remaining bounds are the spend gate, the in-flight claim, and a per-member rate limit, all
 * applied in `requestInsight`. Authorization is re-checked here, server-side; the control being
 * rendered is not the authorization.
 *
 * No model is called in this request path. The action enqueues and returns; the row re-renders as
 * pending (design D1).
 *
 * It returns nothing, because a plain `<form action>` discards a return value and the page is a
 * server component with no client state to put one in. What a refusal needs to be *visible* is
 * already stored: a spend refusal writes the pause the list reads back. `requestInsight` is where
 * the outcome is a value, and is what tests and any future caller use.
 */
export async function requestInsightAction(
  workspaceId: string,
  formData: FormData,
): Promise<void> {
  const pullRequestId = String(formData.get('pullRequestId') ?? '');
  try {
    const { access, session } = await requireWorkspaceAccess(workspaceId);
    const { rows } = await db().query<{ repository_id: string }>(
      'SELECT repository_id FROM pull_requests WHERE workspace_id = $1 AND id = $2',
      [workspaceId, pullRequestId],
    );
    const repositoryId = rows[0]?.repository_id;
    // A pull request the caller cannot see is answered as not found, exactly as the rest of the
    // product does, so the action cannot be used to discover which pull requests exist.
    if (!repositoryId) throw new AccessDeniedError('Not found');
    assertRepositoryVisible(access, repositoryId);

    await requestInsight(db(), {
      workspaceId,
      pullRequestId,
      requestedBy: session.user.id,
    });
    revalidatePath(`/w/${workspaceId}/pulls`);
  } catch (error) {
    if (error instanceof AccessDeniedError) throw new Error('Not found');
    throw error;
  }
}
