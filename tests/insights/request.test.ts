/**
 * Asking for a pull request to be analyzed (design D12, D10 as amended, spec: pr-insights
 * "Insights are generated on request, never swept").
 *
 * D12 gives a browser a path to the deployment's AI budget, which D10 originally asserted did not
 * exist. What makes that defensible is the set of bounds on the path, so each bound is a test: the
 * feature must be permitted, the target must be a pull request in the workspace, the spend gate
 * refuses rather than enqueues, a repeat click costs nothing, and one member cannot loop it.
 */
import { describe, expect, it, onTestFinished } from 'vitest';
import { databaseFixture } from '../helpers/db';
import {
  at,
  BASE_TIME,
  seedCommit,
  seedContributor,
  seedFile,
  seedPullRequest,
  seedRepository,
  seedUser,
  seedWorkspace,
} from '../helpers/factories';
import { analyzePullRequest } from '../../src/analysis/service';
import { listPullRequests } from '../../src/analysis/aggregate';
import { workspaceScope } from '../../src/db/scope';
import { requestInsight } from '../../src/insights/request';
import { requestInsightFor } from '../../src/surfaces/ai-actions';
import { complexityDisplay } from '../../src/surfaces/pull-request-row';
import { AccessDeniedError, type WorkspaceAccess } from '../../src/auth/access';
import { ESTIMATED_CENTS_PER_INSIGHT } from '../../src/insights/service';
import {
  claimInsights,
  insightState,
  listEligible,
  saveInsightSettings,
} from '../../src/insights/store';

const db = databaseFixture();

function withEnv(name: string, value: string | undefined): void {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  onTestFinished(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

/** A configured deployment, without which every request is refused as unconfigured. */
function configuredProvider(): void {
  withEnv('AI_PROVIDER', 'openai-compatible');
  withEnv('AI_BASE_URL', 'https://openllm.example/v1');
  withEnv('AI_API_KEY', 'test-key');
  withEnv('AI_MODEL', 'test-model');
}

async function scenario(options: { enabled?: boolean; pullRequests?: number } = {}) {
  const workspace = await seedWorkspace(db());
  const repository = await seedRepository(db(), workspace.id);
  const author = await seedContributor(db(), workspace.id, { login: 'ada' });
  const member = await seedUser(db(), { login: 'member' });
  await saveInsightSettings(db(), workspace.id, { enabled: options.enabled ?? true });

  const pullRequestIds: string[] = [];
  for (let index = 0; index < (options.pullRequests ?? 1); index++) {
    const pr = await seedPullRequest(db(), {
      workspaceId: workspace.id,
      repositoryId: repository.id,
      authorContributorId: author.id,
      title: `Fix the rate limiter ${index}`,
      mergedAt: at(4 + index),
    });
    await seedFile(db(), {
      workspaceId: workspace.id,
      pullRequestId: pr.id,
      path: 'src/limiter.ts',
      additions: 4,
      deletions: 2,
    });
    await seedCommit(db(), {
      workspaceId: workspace.id,
      pullRequestId: pr.id,
      committedAt: at(2),
    });
    await db().transaction((tx) => analyzePullRequest(tx, pr.id));
    pullRequestIds.push(pr.id);
  }
  return {
    workspaceId: workspace.id,
    repositoryId: repository.id,
    memberId: member.id,
    pullRequestIds,
  };
}

/** Give the workspace's first pull request a delivered insight, as a completed run would. */
async function insightFor(workspaceId: string, score: number) {
  const [input] = await listEligible(db(), workspaceId);
  const { recordInsight } = await import('../../src/insights/store');
  await recordInsight(db(), workspaceId, input!, {
    status: 'insighted',
    score,
    description: 'Corrects an off-by-one.',
    rationale: 'Small and subtle.',
    diffTruncated: false,
  });
  return input!;
}

const jobCount = async (workspaceId: string) =>
  (
    await db().query<{ count: number }>(
      `SELECT count(*)::int AS count FROM jobs
        WHERE workspace_id = $1 AND type = 'workspace.generate_insights'`,
      [workspaceId],
    )
  ).rows[0]!.count;

/** Claims written to `pr_insights` — what a dispatched run leaves, and a queued one does not. */
const claimCount = async (workspaceId: string) =>
  (
    await db().query<{ count: number }>(
      `SELECT count(*)::int AS count FROM pr_insights
        WHERE workspace_id = $1 AND dispatched_at IS NOT NULL`,
      [workspaceId],
    )
  ).rows[0]!.count;

describe('a member asks for a pull request to be analyzed', () => {
  it('queues a job and returns, without calling a model', async () => {
    configuredProvider();
    const { workspaceId, memberId, pullRequestIds } = await scenario();

    const outcome = await requestInsight(db(), {
      workspaceId,
      pullRequestId: pullRequestIds[0]!,
      requestedBy: memberId,
    });

    expect(outcome).toEqual({ status: 'queued' });
    expect(await jobCount(workspaceId)).toBe(1);
    const { rows } = await db().query<{ payload: unknown }>(
      `SELECT payload FROM jobs WHERE type = 'workspace.generate_insights'`,
    );
    const payload = rows[0]!.payload as { pullRequestIds: string[]; requestedBy: string };
    expect(payload.pullRequestIds).toEqual([pullRequestIds[0]]);
    expect(payload.requestedBy).toBe(memberId);
  });

  it('costs nothing the second time, while the first is still queued', async () => {
    configuredProvider();
    const { workspaceId, memberId, pullRequestIds } = await scenario();
    const request = () =>
      requestInsight(db(), {
        workspaceId,
        pullRequestId: pullRequestIds[0]!,
        requestedBy: memberId,
      });

    await request();
    expect(await request()).toEqual({ status: 'in_flight' });
    expect(await jobCount(workspaceId)).toBe(1);
  });

  it('costs nothing the second time, once the run has claimed the pull request', async () => {
    configuredProvider();
    const { workspaceId, memberId, pullRequestIds } = await scenario();
    const [input] = await listEligible(db(), workspaceId);
    await claimInsights(db(), workspaceId, 'run-1', [input!], 'batch');

    const outcome = await requestInsight(db(), {
      workspaceId,
      pullRequestId: pullRequestIds[0]!,
      requestedBy: memberId,
    });

    expect(outcome).toEqual({ status: 'in_flight' });
    expect(await jobCount(workspaceId)).toBe(0);
  });

  it('refuses when insights are off for the workspace', async () => {
    configuredProvider();
    const { workspaceId, memberId, pullRequestIds } = await scenario({ enabled: false });

    const outcome = await requestInsight(db(), {
      workspaceId,
      pullRequestId: pullRequestIds[0]!,
      requestedBy: memberId,
    });

    expect(outcome).toEqual({ status: 'off' });
    expect(await jobCount(workspaceId)).toBe(0);
  });

  it('refuses when no provider is configured', async () => {
    withEnv('AI_PROVIDER', undefined);
    const { workspaceId, memberId, pullRequestIds } = await scenario();

    const outcome = await requestInsight(db(), {
      workspaceId,
      pullRequestId: pullRequestIds[0]!,
      requestedBy: memberId,
    });

    expect(outcome).toEqual({ status: 'unconfigured' });
    expect(await jobCount(workspaceId)).toBe(0);
  });

  it('refuses when the spend bound leaves no room, and says so where owners can see it', async () => {
    configuredProvider();
    withEnv('AI_INSIGHT_SPEND_BOUND_CENTS', String(ESTIMATED_CENTS_PER_INSIGHT - 1));
    const { workspaceId, memberId, pullRequestIds } = await scenario();

    const outcome = await requestInsight(db(), {
      workspaceId,
      pullRequestId: pullRequestIds[0]!,
      requestedBy: memberId,
    });

    expect(outcome.status).toBe('over_bound');
    expect(await jobCount(workspaceId)).toBe(0);
    const { rows } = await db().query<{ paused_reason: string | null }>(
      'SELECT paused_reason FROM workspace_insight_settings WHERE workspace_id = $1',
      [workspaceId],
    );
    expect(rows[0]!.paused_reason).toContain('spend bound');
  });

  it('refuses a member who asks more often than the rate allows, leaving the bound untouched', async () => {
    configuredProvider();
    withEnv('AI_INSIGHT_REQUESTS_PER_MEMBER_PER_HOUR', '1');
    const { workspaceId, memberId, pullRequestIds } = await scenario({ pullRequests: 2 });

    expect(
      await requestInsight(db(), {
        workspaceId,
        pullRequestId: pullRequestIds[0]!,
        requestedBy: memberId,
      }),
    ).toEqual({ status: 'queued' });

    const second = await requestInsight(db(), {
      workspaceId,
      pullRequestId: pullRequestIds[1]!,
      requestedBy: memberId,
    });

    expect(second).toEqual({ status: 'rate_limited', perHour: 1 });
    // A refused request enqueues nothing, so it cannot consume the workspace's remaining bound.
    expect(await jobCount(workspaceId)).toBe(1);
    const { rows } = await db().query<{ spend_consumed_cents: number }>(
      'SELECT spend_consumed_cents FROM workspace_insight_settings WHERE workspace_id = $1',
      [workspaceId],
    );
    expect(rows[0]!.spend_consumed_cents).toBe(0);
  });

  /**
   * Naming a row is the decision (spec: "An insight can be asked for again"). This used to answer
   * *current* and enqueue nothing, which refused the one case a person is most likely to click for:
   * an insight that came back wrong on content that has not changed since.
   */
  it('dispatches for a pull request that already carries a current insight', async () => {
    configuredProvider();
    const { workspaceId, memberId, pullRequestIds } = await scenario();
    await insightFor(workspaceId, 3);

    const outcome = await requestInsight(db(), {
      workspaceId,
      pullRequestId: pullRequestIds[0]!,
      requestedBy: memberId,
    });

    expect(outcome).toEqual({ status: 'queued' });
    expect(await jobCount(workspaceId)).toBe(1);
  });

  it('does nothing for a pull request whose score an owner has set by hand', async () => {
    configuredProvider();
    const { workspaceId, memberId, pullRequestIds } = await scenario();
    await insightFor(workspaceId, 3);
    const { overrideComplexity } = await import('../../src/insights/store');
    await overrideComplexity(db(), workspaceId, pullRequestIds[0]!, 5, memberId);

    // A correction is a decision, not an estimate. No run may overwrite it, so none is dispatched.
    const outcome = await requestInsight(db(), {
      workspaceId,
      pullRequestId: pullRequestIds[0]!,
      requestedBy: memberId,
    });

    expect(outcome).toEqual({ status: 'current' });
    expect(await jobCount(workspaceId)).toBe(0);
  });
});

/**
 * Authorization is not in `requestInsight` — only the request context can answer "may this person
 * read that repository". What is asserted here is the layer that *applies* it, which is now a
 * function taking a resolved access rather than a rule inside a `'use server'` file that nothing
 * could call (design D10).
 */
describe('the analyze request', () => {
  function accessFor(
    workspaceId: string,
    userId: string,
    visibleRepositoryIds: string[],
  ): WorkspaceAccess {
    return {
      workspaceId,
      user: {
        id: userId,
        githubUserId: 1,
        githubNodeId: 'U_1',
        login: 'ada',
        name: null,
        avatarUrl: null,
      },
      role: 'member',
      visibleRepositories: [],
      visibleRepositoryIds,
    };
  }

  const repositoryOf = async (pullRequestId: string): Promise<string> =>
    (
      await db().query<{ repository_id: string }>(
        'SELECT repository_id FROM pull_requests WHERE id = $1',
        [pullRequestId],
      )
    ).rows[0]!.repository_id;

  it('re-checks read access server-side, whatever the browser sent', async () => {
    configuredProvider();
    const { workspaceId, memberId, pullRequestIds } = await scenario();

    // A member who cannot see the repository is refused, even naming a real pull request id.
    await expect(
      requestInsightFor(db(), accessFor(workspaceId, memberId, []), {
        pullRequestId: pullRequestIds[0]!,
        requestedBy: memberId,
      }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    expect(await jobCount(workspaceId)).toBe(0);
  });

  it('answers a pull request outside the workspace as not found, never as refused', async () => {
    configuredProvider();
    const { workspaceId, memberId, pullRequestIds } = await scenario();
    const repositoryId = await repositoryOf(pullRequestIds[0]!);

    // "Not found" rather than "forbidden", so the control cannot be used to discover which pull
    // requests exist.
    await expect(
      requestInsightFor(db(), accessFor(workspaceId, memberId, [repositoryId]), {
        pullRequestId: '00000000-0000-0000-0000-000000000000',
        requestedBy: memberId,
      }),
    ).rejects.toThrow('Not found');
  });

  it('enqueues for a member who can see the repository, and calls no model doing it', async () => {
    configuredProvider();
    const { workspaceId, memberId, pullRequestIds } = await scenario();
    const repositoryId = await repositoryOf(pullRequestIds[0]!);

    const outcome = await requestInsightFor(
      db(),
      accessFor(workspaceId, memberId, [repositoryId]),
      { pullRequestId: pullRequestIds[0]!, requestedBy: memberId },
    );

    expect(outcome).toEqual({ status: 'queued' });
    expect(await jobCount(workspaceId)).toBe(1);
  });
});

/**
 * What the member sees between clicking and the queue moving (task 10.2).
 *
 * The bug this exists to keep fixed: the request wrote nothing to `pr_insights` — the claim is
 * written later, by the job — so the re-render after a click found an unchanged row and correctly
 * offered `AI Analyze` again. The click was invisible until dispatch, which on this deployment's
 * drain cadence is tens of minutes later. The fix is not client-side optimism over a row that
 * genuinely has not changed: it is reading the queued job, which is the record of the request.
 */
describe('a request is visible before it is dispatched', () => {
  const listScope = (repositoryId: string) => ({
    period: { start: BASE_TIME, end: at(48), label: 'two days' },
    repositoryIds: [repositoryId],
  });

  const rowFor = async (workspaceId: string, repositoryId: string) => {
    const [row] = await listPullRequests(
      workspaceScope(db(), workspaceId),
      listScope(repositoryId),
      {},
    );
    return row!;
  };

  it('reads as acknowledged on the next render, before any job has run', async () => {
    configuredProvider();
    const { workspaceId, memberId, pullRequestIds, repositoryId } = await scenario();

    const before = await rowFor(workspaceId, repositoryId);
    expect(complexityDisplay(before, { canRequest: true })).toMatchObject({
      kind: 'absent',
      canAnalyze: true,
    });

    expect(
      await requestInsight(db(), {
        workspaceId,
        pullRequestId: pullRequestIds[0]!,
        requestedBy: memberId,
      }),
    ).toEqual({ status: 'queued' });

    // Nothing has run: no worker has touched the job, and no claim exists to read.
    expect(await claimCount(workspaceId)).toBe(0);

    const after = await rowFor(workspaceId, repositoryId);
    expect(after.insightRequested).toBe(true);
    // The stored row is untouched, which is the point — the acknowledgement is not a fake result.
    expect(after.insightStatus).toBeNull();
    expect(after.complexityBand).toBeNull();
    expect(complexityDisplay(after, { canRequest: true })).toMatchObject({
      kind: 'pending',
      stage: 'requested',
      canAnalyze: false,
    });

    // And the owner's count of work owed moves with it, rather than lagging the queue.
    expect((await insightState(db(), workspaceId)).pending).toBe(1);
  });

  it('still collapses a second request while the first is outstanding', async () => {
    configuredProvider();
    const { workspaceId, memberId, pullRequestIds, repositoryId } = await scenario();
    const request = () =>
      requestInsight(db(), {
        workspaceId,
        pullRequestId: pullRequestIds[0]!,
        requestedBy: memberId,
      });

    await request();
    expect(await request()).toEqual({ status: 'in_flight' });
    expect(await jobCount(workspaceId)).toBe(1);

    // One request, counted once: the acknowledgement is per pull request, not per click.
    expect((await insightState(db(), workspaceId)).pending).toBe(1);
    // And the control is not offered again, which is what invited the second click.
    const row = await rowFor(workspaceId, repositoryId);
    expect(complexityDisplay(row, { canRequest: true })).toMatchObject({ canAnalyze: false });
  });

  it('hands over to the claim without a gap when the run is dispatched', async () => {
    configuredProvider();
    const { workspaceId, memberId, pullRequestIds, repositoryId } = await scenario();
    await requestInsight(db(), {
      workspaceId,
      pullRequestId: pullRequestIds[0]!,
      requestedBy: memberId,
    });

    // The job runs: it claims the pull request and then leaves the queue. The row reports the same
    // thing throughout, and only the stage changes — the two halves of the wait overlap because the
    // claim is written inside the job, so neither hand-off can show *nothing has been asked*.
    const [input] = await listEligible(db(), workspaceId);
    await claimInsights(db(), workspaceId, 'run-1', [input!], 'batch');
    await db().query(
      `UPDATE jobs SET state = 'succeeded' WHERE type = 'workspace.generate_insights'`,
    );

    const row = await rowFor(workspaceId, repositoryId);
    expect(row.insightRequested).toBe(false);
    expect(complexityDisplay(row, { canRequest: true })).toMatchObject({
      kind: 'pending',
      stage: 'dispatched',
      canAnalyze: false,
    });
    expect((await insightState(db(), workspaceId)).pending).toBe(1);
  });

  it('gives the control back when the job is given up on', async () => {
    configuredProvider();
    const { workspaceId, memberId, pullRequestIds, repositoryId } = await scenario();
    await requestInsight(db(), {
      workspaceId,
      pullRequestId: pullRequestIds[0]!,
      requestedBy: memberId,
    });

    // A job that has exhausted its attempts owes nothing further. The acknowledgement lapses with
    // it — no second expiry rule to keep in step with the claim's TTL, because there is no second
    // record.
    await db().query(`UPDATE jobs SET state = 'failed' WHERE type = 'workspace.generate_insights'`);

    const row = await rowFor(workspaceId, repositoryId);
    expect(complexityDisplay(row, { canRequest: true })).toMatchObject({
      kind: 'absent',
      canAnalyze: true,
    });
    expect((await insightState(db(), workspaceId)).pending).toBe(0);
  });
});
