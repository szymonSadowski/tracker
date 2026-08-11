/**
 * What the AI server actions actually do, as functions something can call (design D10, D12).
 *
 * The rules here — an owner-only setting, a re-checked read permission, a pull request the caller
 * cannot see answered as "not found", enabling a feature enqueuing nothing — used to live inside
 * `'use server'` functions in `app/`, which nothing can invoke. They were asserted by reading those
 * files as text and matching a regular expression over them. That is not a testing style; it was
 * the only interface those rules had.
 *
 * Authorization is still established by the request context, because only the request context can
 * answer "who is this" — but it is *applied* here, against a `WorkspaceAccess` the caller passes
 * in, so a test can hand this a member and watch it refuse.
 *
 * Note what these cannot do: they set a flag or a score, or name one pull request. There is no path
 * for caller-supplied text to reach the provider, so no browser can spend the deployment's AI
 * budget or use the tracker as an open model relay.
 */
import 'server-only';
import { AccessDeniedError, assertRepositoryVisible, type WorkspaceAccess } from '../auth/access';
import { CLASSIFICATION_JOB_PRIORITY } from '../classification/service';
import { saveClassificationSettings } from '../classification/store';
import type { Database, Queryable } from '../db/driver';
import { enqueue } from '../jobs/queue';
import { requestInsight, type InsightRequestOutcome } from '../insights/request';
import { MAX_COMPLEXITY_SCORE, MIN_COMPLEXITY_SCORE } from '../insights/model';
import { overrideComplexity, saveInsightSettings } from '../insights/store';

/** Owner-only, checked here rather than in the component that renders the control. */
function requireOwner(access: WorkspaceAccess): void {
  if (access.role !== 'owner') throw new AccessDeniedError();
}

/**
 * Ask for one pull request to be analyzed.
 *
 * Any member who can read the repository may ask — the person reading the list is the person who
 * wants the glance, and routing that through an owner would defeat the feature. What keeps that
 * from being a hole in D10 is the shape of what can be asked: the only thing this accepts is a
 * pull request id, and the only content that can reach the provider is a diff already in scope for
 * that member.
 *
 * A pull request the caller cannot see is *not found* rather than refused, exactly as the rest of
 * the product answers, so this cannot be used to discover which pull requests exist.
 *
 * No model is called here. The spend gate, the in-flight claim, and the per-member rate limit are
 * all applied inside `requestInsight`, which enqueues and returns (design D1).
 */
export async function requestInsightFor(
  database: Database,
  access: WorkspaceAccess,
  input: { pullRequestId: string; requestedBy: string },
): Promise<InsightRequestOutcome> {
  const { rows } = await database.query<{ repository_id: string }>(
    'SELECT repository_id FROM pull_requests WHERE workspace_id = $1 AND id = $2',
    [access.workspaceId, input.pullRequestId],
  );
  const repositoryId = rows[0]?.repository_id;
  if (!repositoryId) throw new AccessDeniedError('Not found');
  assertRepositoryVisible(access, repositoryId);

  return requestInsight(database, {
    workspaceId: access.workspaceId,
    pullRequestId: input.pullRequestId,
    requestedBy: input.requestedBy,
  });
}

/**
 * Turn classification on or off.
 *
 * The only decision exposed is on or off. The spend bound and confidence threshold keep their
 * stored values — they are operational bounds, not a choice to put in front of an owner.
 *
 * Classification sends titles, descriptions, commit messages, changed paths, and line counts — no
 * file contents — so enabling it carries no source-transmission disclosure. That is the difference
 * between this control and the insight one below it, and it is why this one starts work and that
 * one does not.
 */
export async function setClassificationEnabled(
  db: Queryable,
  access: WorkspaceAccess,
  enabled: boolean,
): Promise<void> {
  requireOwner(access);
  await saveClassificationSettings(db, access.workspaceId, {
    enabled,
    // Turning it back on clears a pause the previous bound caused; the next run decides afresh.
    pausedReason: null,
  });
  if (enabled) {
    await enqueue(db, {
      workspaceId: access.workspaceId,
      type: 'workspace.classify_pull_requests',
      payload: {},
      dedupeKey: `classification:${access.workspaceId}`,
      priority: CLASSIFICATION_JOB_PRIORITY,
    });
  }
}

/**
 * Turn insights on or off.
 *
 * **This is a permission gate, not a start button** (design D12). Turning insights on permits
 * generation in this workspace and enqueues nothing: no diff is retrieved and no provider call is
 * made until a member asks for a particular pull request. Sweeping the backlog on enable is what
 * this used to do, and it is what turned a 500c bound into a budget for analyzing hundreds of pull
 * requests nobody would read.
 *
 * What turning it on does mean is that diff content can now be sent to the configured provider;
 * the control that submits this says so and names the provider (design R8).
 */
export async function setInsightsEnabled(
  db: Queryable,
  access: WorkspaceAccess,
  enabled: boolean,
): Promise<void> {
  requireOwner(access);
  await saveInsightSettings(db, access.workspaceId, {
    enabled,
    // Clear any per-workspace bound left over from when this page exposed one. Nothing can set it
    // now, so a stale value would be a bound no owner could see or raise — and one set too low
    // pauses every run forever. Null hands the decision back to the deployment default.
    spendBoundCents: null,
    pausedReason: null,
  });
}

/**
 * An owner sets a complexity score by hand. The band is recomputed from it, the insight is marked
 * human-corrected, and no later automatic run overwrites it.
 */
export async function correctComplexity(
  db: Queryable,
  access: WorkspaceAccess,
  input: { pullRequestId: string; score: number; correctedBy: string },
): Promise<void> {
  requireOwner(access);
  if (
    Number.isNaN(input.score) ||
    input.score < MIN_COMPLEXITY_SCORE ||
    input.score > MAX_COMPLEXITY_SCORE
  ) {
    throw new Error(
      `Complexity must be between ${MIN_COMPLEXITY_SCORE} and ${MAX_COMPLEXITY_SCORE}`,
    );
  }
  await overrideComplexity(
    db,
    access.workspaceId,
    input.pullRequestId,
    input.score,
    input.correctedBy,
  );
}
