/**
 * The AI job handlers (design D1, D4, D12).
 *
 * These are the composition point — provider resolution, installation health, diff retrieval,
 * generation, collection — and until the registry took its dependencies as arguments, no test
 * could enter them: `workspace.generate_insights`, `workspace.collect_ai_run` and the two retired
 * collect types were executed by nothing. What is asserted here is the composition, with the same
 * fakes the service tests already use.
 */
import { describe, expect, it } from 'vitest';
import { databaseFixture } from '../helpers/db';
import {
  at,
  seedCommit,
  seedContributor,
  seedFile,
  seedPullRequest,
  seedRepository,
  seedWorkspace,
} from '../helpers/factories';
import { createHandlers, type HandlerDeps } from '../../src/jobs/handlers';
import { workspaceScope } from '../../src/db/scope';
import { analyzePullRequest } from '../../src/analysis/service';
import { saveInsightSettings } from '../../src/insights/store';
import { saveClassificationSettings } from '../../src/classification/store';
import { RateLimitTracker } from '../../src/github/rate-limit';
import { countJobs } from '../../src/jobs/queue';
import type { AiOutcome, AiProvider, AiRequest, AiTask } from '../../src/ai/provider';
import type { JobContext, JobHandler } from '../../src/jobs/worker';
import type { JobType } from '../../src/jobs/types';

const db = databaseFixture();

/** Answers in place, as the default deployment's provider does. */
class FakeProvider implements AiProvider {
  readonly name = 'fake';
  readonly model = 'fake-model';
  readonly dispatch = 'sync' as const;
  seen: AiRequest[] = [];

  constructor(private readonly answer: (customId: string) => AiOutcome) {}

  async run(
    _task: AiTask,
    requests: readonly AiRequest[],
    onItem: (o: AiOutcome) => Promise<void>,
  ) {
    for (const request of requests) {
      this.seen.push(request);
      await onItem(this.answer(request.customId));
    }
    return undefined;
  }
}

const scored =
  (score: number) =>
  (customId: string): AiOutcome => ({
    customId,
    status: 'ok',
    value: { complexity: score, description: 'a small fix', rationale: 'because' },
  });

/** A GitHub context that answers with one file and never touches the network. */
function fakeGitHub() {
  return {
    rest: {
      listPullRequestFiles: async () => [
        {
          filename: 'src/limiter.ts',
          additions: 4,
          deletions: 2,
          status: 'modified',
          patch: '@@ -1,1 +1,1 @@\n-old\n+new',
        },
      ],
    },
    rateLimit: new RateLimitTracker(0),
    graphql: {},
    sync: { backfillWindowDays: 90 },
  } as never;
}

function depsWith(provider: AiProvider | null): HandlerDeps {
  return {
    resolveProvider: () => provider,
    gitHubContextForWorkspace: async () => fakeGitHub(),
  };
}

/** Run one handler as the worker would, without a worker. */
async function runHandler(
  type: JobType,
  deps: HandlerDeps,
  workspaceId: string,
  payload: unknown,
): Promise<string[]> {
  const logged: string[] = [];
  const handler = createHandlers(deps)[type] as JobHandler | undefined;
  expect(handler).toBeTypeOf('function');
  const ctx = {
    db: db(),
    job: { id: 'job-1', type } as never,
    payload,
    workspaceId,
    scope: workspaceScope(db(), workspaceId),
    log: (message: string) => void logged.push(message),
  } as unknown as JobContext;
  await handler!(ctx);
  return logged;
}

async function scenario() {
  const workspace = await seedWorkspace(db());
  const repository = await seedRepository(db(), workspace.id);
  const author = await seedContributor(db(), workspace.id, { login: 'ada' });
  const pr = await seedPullRequest(db(), {
    workspaceId: workspace.id,
    repositoryId: repository.id,
    authorContributorId: author.id,
    title: 'Fix the rate limiter',
    mergedAt: at(4),
  });
  await seedFile(db(), {
    workspaceId: workspace.id,
    pullRequestId: pr.id,
    path: 'src/limiter.ts',
    additions: 4,
    deletions: 2,
  });
  await seedCommit(db(), { workspaceId: workspace.id, pullRequestId: pr.id, committedAt: at(2) });
  await db().transaction((tx) => analyzePullRequest(tx, pr.id));
  return { workspaceId: workspace.id, pullRequestId: pr.id };
}

describe('generating insights', () => {
  it('does nothing at all, and fails nothing, when no provider is configured', async () => {
    const { workspaceId, pullRequestId } = await scenario();
    await saveInsightSettings(db(), workspaceId, { enabled: true });

    const logged = await runHandler('workspace.generate_insights', depsWith(null), workspaceId, {
      pullRequestIds: [pullRequestId],
    });

    // A normal early return with a reason: an unconfigured deployment produces no failing jobs
    // and no retry churn (design D4).
    expect(logged).toEqual(['insights skipped']);
    const { rows } = await db().query('SELECT * FROM pr_insights');
    expect(rows).toHaveLength(0);
  });

  it('writes an insight for the pull request that was asked about', async () => {
    const { workspaceId, pullRequestId } = await scenario();
    await saveInsightSettings(db(), workspaceId, { enabled: true });
    const provider = new FakeProvider(scored(4));

    await runHandler('workspace.generate_insights', depsWith(provider), workspaceId, {
      pullRequestIds: [pullRequestId],
    });

    expect(provider.seen).toHaveLength(1);
    const { rows } = await db().query<{ status: string; complexity_band: string }>(
      'SELECT status, complexity_band FROM pr_insights',
    );
    expect(rows[0]).toEqual({ status: 'insighted', complexity_band: 'high' });
  });

  it('retrieves no diff and calls no provider while insights are off', async () => {
    const { workspaceId, pullRequestId } = await scenario();
    await saveInsightSettings(db(), workspaceId, { enabled: false });
    const provider = new FakeProvider(scored(4));

    await runHandler('workspace.generate_insights', depsWith(provider), workspaceId, {
      pullRequestIds: [pullRequestId],
    });

    // Off means off: the gate refuses before anything is listed, let alone fetched (design D12).
    expect(provider.seen).toEqual([]);
  });
});

describe('collecting a deferred run', () => {
  it('routes to the feature named in the payload, whichever one it is', async () => {
    const { workspaceId } = await scenario();
    await saveInsightSettings(db(), workspaceId, { enabled: true });
    await saveClassificationSettings(db(), workspaceId, { enabled: true });
    const provider = new FakeProvider(scored(3));

    // One job type for both features. A provider that answers in place has nothing to resume, so
    // both simply report no outstanding work rather than failing.
    const insights = await runHandler('workspace.collect_ai_run', depsWith(provider), workspaceId, {
      feature: 'insights',
      token: 'run-1',
    });
    const classification = await runHandler(
      'workspace.collect_ai_run',
      depsWith(provider),
      workspaceId,
      { feature: 'classification', token: 'run-1' },
    );

    expect(insights).toEqual(['run collected']);
    expect(classification).toEqual(['run collected']);
    expect(await countJobs(db(), { workspaceId, type: 'workspace.collect_ai_run' })).toBe(0);
  });

  it('skips without failing when the provider has been unconfigured since dispatch', async () => {
    const { workspaceId } = await scenario();

    const logged = await runHandler('workspace.collect_ai_run', depsWith(null), workspaceId, {
      feature: 'insights',
      token: 'run-1',
    });

    expect(logged).toEqual(['collect skipped']);
  });
});
