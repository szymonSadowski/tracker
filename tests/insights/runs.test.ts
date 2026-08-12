/**
 * Dispatch, claims, and the ledger (design D11, spec: pr-insights "Insight work is bounded and
 * observable").
 *
 * These are the properties whose absence produced 0 insights, 0 failures, and 380c of a 500c bound
 * consumed on the first real run: a dispatch that nothing marked as in flight, spend charged for
 * work never delivered, an all-or-nothing gate, and a batch chunk that could never chain. Each one
 * has a test here, and each one is exercised against a fake provider with no network.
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
import { complexityDisplay } from '../../src/surfaces/pull-request-row';
import { RateLimitTracker } from '../../src/github/rate-limit';
import type { RestFile } from '../../src/github/rest';
import type { AiOutcome, AiRequest, AiTask, AiProvider } from '../../src/ai/provider';
import { affordablePrefix, periodElapsed, SpendMeter, usageCents } from '../../src/ai/spend';
import {
  collectInsights,
  ESTIMATED_CENTS_PER_INSIGHT,
  generateInsights,
} from '../../src/insights/service';
import {
  INSIGHT_RUN_TTL_MS,
  isClaimed,
  listEligible,
  loadInsightSettings,
  overrideComplexity,
  saveInsightSettings,
} from '../../src/insights/store';

const db = databaseFixture();

const SCORED = {
  complexity: 3,
  description: 'Corrects an off-by-one in the token bucket.',
  rationale: 'One small change with a subtle boundary condition.',
};

class FakeSyncProvider implements AiProvider {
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

/**
 * Answers in place, and answers nothing — a synchronous pass killed after it dispatched. The claim
 * it leaves behind is the only trace of it, which is exactly what the run TTL is for (design D14).
 */
class FakeAbandonedSyncProvider implements AiProvider {
  readonly name = 'fake-abandoned';
  readonly model = 'fake-model';
  readonly dispatch = 'sync' as const;

  async run(_task: AiTask, _requests: readonly AiRequest[]) {
    return undefined;
  }
}

/** Defer and return; results land later, or never. Exactly the shape D11 was written about. */
class FakeBatchProvider implements AiProvider {
  readonly name = 'fake-batch';
  readonly model = 'fake-model';
  readonly dispatch = 'batch' as const;
  submitted: AiRequest[][] = [];
  finished = false;
  outcomes: AiOutcome[] = [];

  async run(_task: AiTask, requests: readonly AiRequest[]) {
    this.submitted.push([...requests]);
    return { token: `batch-${this.submitted.length}` };
  }

  async resume(_token: string, onItem: (outcome: AiOutcome) => Promise<void>) {
    if (!this.finished) return { pending: true };
    for (const outcome of this.outcomes) await onItem(outcome);
    return { pending: false };
  }
}

const DEFAULT_FILES: RestFile[] = [
  {
    filename: 'src/limiter.ts',
    additions: 4,
    deletions: 2,
    status: 'modified',
    patch: '@@ -10,3 +10,3 @@\n-  if (tokens > capacity) {\n+  if (tokens >= capacity) {',
  },
];

function deps(provider: AiProvider, batchSize?: number) {
  return {
    provider,
    rest: { listPullRequestFiles: async () => DEFAULT_FILES } as never,
    rateLimit: new RateLimitTracker(200),
    batchSize,
  };
}

function withEnv(name: string, value: string | undefined): void {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  onTestFinished(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

async function scenario(pullRequests = 1) {
  const workspace = await seedWorkspace(db());
  const repository = await seedRepository(db(), workspace.id);
  const author = await seedContributor(db(), workspace.id, { login: 'ada' });
  await saveInsightSettings(db(), workspace.id, { enabled: true });

  const ids: string[] = [];
  for (let index = 0; index < pullRequests; index++) {
    const pr = await seedPullRequest(db(), {
      workspaceId: workspace.id,
      repositoryId: repository.id,
      authorContributorId: author.id,
      title: `Fix the rate limiter ${index}`,
      body: 'Corrects an off-by-one.',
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
    ids.push(pr.id);
  }
  return { workspaceId: workspace.id, repositoryId: repository.id, pullRequestIds: ids };
}

const consumed = async (workspaceId: string) =>
  (await loadInsightSettings(db(), workspaceId)).spendConsumedCents;

describe('the spend gate', () => {
  it('takes the affordable prefix rather than refusing a chunk it has partial headroom for', () => {
    // 20 awaiting analysis, 12 items of headroom: the answer is 12, not zero. Refusing the whole
    // chunk is what wedged a workspace that still had budget (design D8 as amended).
    expect(
      affordablePrefix({
        eligible: 20,
        estimateCentsPerItem: 10,
        consumedCents: 380,
        boundCents: 500,
      }),
    ).toEqual({ affordable: 12, pausedReason: null });
  });

  it('pauses only when the prefix is empty, and says why', () => {
    const gate = affordablePrefix({
      eligible: 3,
      estimateCentsPerItem: 10,
      consumedCents: 495,
      boundCents: 500,
    });
    expect(gate.affordable).toBe(0);
    expect(gate.pausedReason).toContain('spend bound');
  });

  it('treats a null bound as unbounded', () => {
    expect(
      affordablePrefix({
        eligible: 7,
        estimateCentsPerItem: 10,
        consumedCents: 10_000,
        boundCents: null,
      }).affordable,
    ).toBe(7);
  });

  it('analyzes what the bound covers and leaves the rest eligible', async () => {
    const { workspaceId } = await scenario(3);
    withEnv('AI_INSIGHT_SPEND_BOUND_CENTS', String(ESTIMATED_CENTS_PER_INSIGHT * 2));
    const provider = new FakeSyncProvider((customId) => ({
      customId,
      status: 'ok',
      value: SCORED,
    }));

    const outcome = await generateInsights(db(), workspaceId, deps(provider));

    expect(outcome).toMatchObject({ eligible: 3, dispatched: 2, insighted: 2, pausedReason: null });
    // The remainder stays eligible rather than being failed (spec: "Part of the requested work is
    // affordable").
    expect(await listEligible(db(), workspaceId)).toHaveLength(1);
  });
});

describe('the ledger', () => {
  it('charges nothing for a dispatch that never delivers', async () => {
    const { workspaceId } = await scenario();
    const provider = new FakeBatchProvider();

    const outcome = await generateInsights(db(), workspaceId, deps(provider));

    expect(outcome.dispatched).toBe(1);
    expect(outcome.insighted).toBe(0);
    // Submitted, not collected. It produced nothing, so it cost the ledger nothing (design D11).
    expect(await consumed(workspaceId)).toBe(0);
  });

  it('charges on delivery, at the usage the provider reported', async () => {
    const { workspaceId } = await scenario();
    withEnv('AI_INPUT_CENTS_PER_MTOK', '3');
    withEnv('AI_OUTPUT_CENTS_PER_MTOK', '15');
    const provider = new FakeSyncProvider((customId) => ({
      customId,
      status: 'ok',
      value: SCORED,
      usage: { inputTokens: 1_000_000, outputTokens: 200_000 },
    }));

    await generateInsights(db(), workspaceId, deps(provider));

    // 3 + 3 = 6c of actual usage, not the 10c estimate that seeded the gate.
    expect(await consumed(workspaceId)).toBe(6);
  });

  it('falls back to the estimate only where the provider reports no usage', async () => {
    const { workspaceId } = await scenario();
    const provider = new FakeSyncProvider((customId) => ({
      customId,
      status: 'ok',
      value: SCORED,
    }));

    await generateInsights(db(), workspaceId, deps(provider));

    expect(await consumed(workspaceId)).toBe(ESTIMATED_CENTS_PER_INSIGHT);
  });

  it('reports no cost where the deployment has not been told the price', () => {
    expect(usageCents({ inputTokens: 1000, outputTokens: 10 })).toBeNull();
    expect(usageCents(undefined)).toBeNull();
  });

  it('accumulates fractions of a cent instead of rounding each of them to nothing', async () => {
    const charges: number[] = [];
    const meter = new SpendMeter(async (cents) => {
      charges.push(cents);
    });
    // Five results at 0.4c. Charged independently against a whole-cent ledger each would round to
    // zero and the workspace would read as having spent nothing.
    for (let index = 0; index < 5; index++) await meter.charge(0.4);
    await meter.flush();
    expect(charges.reduce((sum, cents) => sum + cents, 0)).toBe(2);
  });

  it('starts a new period, releasing a workspace the previous bound paused', async () => {
    const { workspaceId } = await scenario();
    withEnv('AI_INSIGHT_SPEND_BOUND_CENTS', String(ESTIMATED_CENTS_PER_INSIGHT));
    await saveInsightSettings(db(), workspaceId, {
      spendConsumedCents: ESTIMATED_CENTS_PER_INSIGHT,
      spendPeriodStart: new Date(Date.now() - 60 * 24 * 3600_000),
      pausedReason: 'Paused: the bound left no room',
    });
    const provider = new FakeSyncProvider((customId) => ({
      customId,
      status: 'ok',
      value: SCORED,
    }));

    const outcome = await generateInsights(db(), workspaceId, deps(provider));

    expect(outcome.insighted).toBe(1);
    const settings = await loadInsightSettings(db(), workspaceId);
    expect(settings.pausedReason).toBeNull();
    // The new period's consumption starts from this run alone.
    expect(settings.spendConsumedCents).toBe(ESTIMATED_CENTS_PER_INSIGHT);
  });

  it('does not reset a period that is still current', () => {
    expect(periodElapsed(new Date(Date.now() - 2 * 24 * 3600_000))).toBe(false);
    expect(periodElapsed(new Date(Date.now() - 60 * 24 * 3600_000))).toBe(true);
  });
});

describe('the in-flight claim', () => {
  it('excludes a claimed pull request from eligibility, so a batch is never submitted twice', async () => {
    const { workspaceId } = await scenario();
    const provider = new FakeBatchProvider();

    await generateInsights(db(), workspaceId, deps(provider));
    expect(await listEligible(db(), workspaceId)).toHaveLength(0);

    // The pass that used to re-fetch the diff and submit a second batch for identical work.
    const second = await generateInsights(db(), workspaceId, deps(provider));
    expect(second.dispatched).toBe(0);
    expect(provider.submitted).toHaveLength(1);
  });

  it('reclaims a claim older than the run TTL', async () => {
    const { workspaceId } = await scenario();
    await generateInsights(db(), workspaceId, deps(new FakeBatchProvider()));

    await db().query('UPDATE pr_insights SET dispatched_at = $1', [
      new Date(Date.now() - INSIGHT_RUN_TTL_MS.batch - 60_000),
    ]);

    // A batch that never returns must not strand its pull requests permanently.
    expect(await listEligible(db(), workspaceId)).toHaveLength(1);
  });

  it('leaves a claimed pull request reading as pending, with no score', async () => {
    const { workspaceId } = await scenario();
    await generateInsights(db(), workspaceId, deps(new FakeBatchProvider()));

    const { rows } = await db().query<{ status: string; complexity_score: number | null }>(
      'SELECT status, complexity_score FROM pr_insights',
    );
    // The table's invariant is unchanged by the new status: a success has a value, a claim has none.
    expect(rows[0]).toEqual({ status: 'pending', complexity_score: null });
  });
});

/**
 * How long a claim is held is a property of the run that set it (design D14, spec: "The run time
 * limit suits the kind of dispatch that set it").
 *
 * One 26-hour constant covered both kinds, sized for a batch provider's turnaround. A synchronous
 * run cannot outlive the drain pass that dispatched it, so a killed one pinned its pull request at
 * *Pending* — which renders no control — for a day: no result to see and no way to ask again.
 */
describe('the run TTL suits the dispatch that set it', () => {
  /** Age every claim, without waiting. */
  const age = (ms: number) =>
    db().query('UPDATE pr_insights SET dispatched_at = $1', [new Date(Date.now() - ms)]);

  it('reclaims an abandoned synchronous claim on the short horizon', async () => {
    const { workspaceId, repositoryId, pullRequestIds } = await scenario();
    // A run that claims and is then killed before delivering: the claim is what survives it.
    await generateInsights(db(), workspaceId, deps(new FakeAbandonedSyncProvider()));
    expect(await isClaimed(db(), workspaceId, pullRequestIds[0]!)).toBe(true);

    await age(INSIGHT_RUN_TTL_MS.sync + 60_000);

    // Eligible again, and the surface says so: nothing has been asked, and the control asks.
    expect(await listEligible(db(), workspaceId)).toHaveLength(1);
    expect(await isClaimed(db(), workspaceId, pullRequestIds[0]!)).toBe(false);
    const [row] = await listPullRequests(
      workspaceScope(db(), workspaceId),
      { period: { start: BASE_TIME, end: at(24), label: 'a day' }, repositoryIds: [repositoryId] },
      {},
    );
    expect(row!.insightStatus).toBeNull();
    expect(complexityDisplay(row!, { canRequest: true })).toMatchObject({
      kind: 'absent',
      canAnalyze: true,
    });
  });

  it('still holds a batch claim of exactly the same age', async () => {
    const { workspaceId, pullRequestIds } = await scenario();
    await generateInsights(db(), workspaceId, deps(new FakeBatchProvider()));

    await age(INSIGHT_RUN_TTL_MS.sync + 60_000);

    // The same hour that abandons a synchronous run is nothing to a provider allowed a day.
    expect(await listEligible(db(), workspaceId)).toHaveLength(0);
    expect(await isClaimed(db(), workspaceId, pullRequestIds[0]!)).toBe(true);
  });

  it('releases neither kind while its run can still deliver', async () => {
    const sync = await scenario();
    await generateInsights(db(), sync.workspaceId, deps(new FakeAbandonedSyncProvider()));
    const batch = await scenario();
    await generateInsights(db(), batch.workspaceId, deps(new FakeBatchProvider()));

    // Just inside each horizon. This is the property `claim-window.ts` exists to protect, and the
    // one a shortened TTL could break: a claim released while its run is alive gets the same pull
    // request dispatched and billed twice.
    await age(INSIGHT_RUN_TTL_MS.sync - 60_000);
    expect(await listEligible(db(), sync.workspaceId)).toHaveLength(0);
    expect(await isClaimed(db(), sync.workspaceId, sync.pullRequestIds[0]!)).toBe(true);

    await age(INSIGHT_RUN_TTL_MS.batch - 60_000);
    expect(await listEligible(db(), batch.workspaceId)).toHaveLength(0);
    expect(await isClaimed(db(), batch.workspaceId, batch.pullRequestIds[0]!)).toBe(true);
  });

  it('reads a claim written before the kind was recorded on the long horizon', async () => {
    const { workspaceId, pullRequestIds } = await scenario();
    await generateInsights(db(), workspaceId, deps(new FakeAbandonedSyncProvider()));
    await db().query(`UPDATE pr_insights SET dispatch_kind = NULL`);

    await age(INSIGHT_RUN_TTL_MS.sync + 60_000);

    // Being released late costs a wait; being released early costs a duplicate dispatch. A row that
    // names no kind takes the safe horizon rather than a guess.
    expect(await isClaimed(db(), workspaceId, pullRequestIds[0]!)).toBe(true);
    expect(await listEligible(db(), workspaceId)).toHaveLength(0);
  });
});

/**
 * Asking for a second opinion must not cost the first (spec: "An insight can be asked for again").
 *
 * A claim used to mean `status = 'pending'`, which meant writing one cleared the score. That was
 * harmless while a claim could only land on an empty row, and became data loss the moment a row
 * with an insight could be re-analyzed: the old answer was gone before the model was called, so a
 * run that then failed or never returned left the pull request with neither.
 */
describe('asking for an insight again', () => {
  async function stored(workspaceId: string) {
    const { rows } = await db().query<{
      status: string;
      complexity_score: number | null;
      description: string | null;
    }>('SELECT status, complexity_score, description FROM pr_insights WHERE workspace_id = $1', [
      workspaceId,
    ]);
    return rows[0]!;
  }

  async function firstInsight(workspaceId: string) {
    const provider = new FakeSyncProvider((customId) => ({
      customId,
      status: 'ok' as const,
      value: SCORED,
    }));
    await generateInsights(db(), workspaceId, deps(provider), {
      pullRequestIds: (await listEligible(db(), workspaceId)).map((i) => i.pullRequestId),
    });
    expect((await stored(workspaceId)).complexity_score).toBe(3);
  }

  it('keeps the existing insight on screen while its replacement is outstanding', async () => {
    const { workspaceId, pullRequestIds } = await scenario();
    await firstInsight(workspaceId);

    // A batch provider defers, so the claim is written and nothing has landed yet — the window in
    // which the row used to go blank.
    await generateInsights(db(), workspaceId, deps(new FakeBatchProvider()), { pullRequestIds });

    const row = await stored(workspaceId);
    expect(row.status).toBe('insighted');
    expect(row.complexity_score).toBe(3);
    expect(row.description).toBe(SCORED.description);
  });

  it('does not offer or dispatch a second run while one is outstanding', async () => {
    const { workspaceId, pullRequestIds } = await scenario();
    await firstInsight(workspaceId);
    const provider = new FakeBatchProvider();
    await generateInsights(db(), workspaceId, deps(provider), { pullRequestIds });

    // The claim is the collapse, and it holds over a row that is still showing an answer.
    expect(await isClaimed(db(), workspaceId, pullRequestIds[0]!)).toBe(true);
    const second = await generateInsights(db(), workspaceId, deps(provider), { pullRequestIds });
    expect(second.dispatched).toBe(0);
    expect(provider.submitted).toHaveLength(1);
  });

  it('replaces the insight once the new result lands', async () => {
    const { workspaceId, pullRequestIds } = await scenario();
    await firstInsight(workspaceId);

    const provider = new FakeSyncProvider((customId) => ({
      customId,
      status: 'ok' as const,
      value: { ...SCORED, complexity: 5, description: 'Reworks the bucket refill.' },
    }));
    await generateInsights(db(), workspaceId, deps(provider), { pullRequestIds });

    const row = await stored(workspaceId);
    expect(row.complexity_score).toBe(5);
    expect(row.description).toBe('Reworks the bucket refill.');
  });

  it('keeps the previous insight when the new run fails', async () => {
    const { workspaceId, pullRequestIds } = await scenario();
    await firstInsight(workspaceId);

    const provider = new FakeSyncProvider((customId) => ({
      customId,
      status: 'ok' as const,
      // Out of range: a failure, and one that must not degrade the row to absence.
      value: { ...SCORED, complexity: 9 },
    }));
    await generateInsights(db(), workspaceId, deps(provider), { pullRequestIds });

    const row = await stored(workspaceId);
    expect(row.status).toBe('insighted');
    expect(row.complexity_score).toBe(3);

    // The attempt is still reported — a preserved insight does not hide that a refresh went wrong.
    const { rows } = await db().query<{ failure_reason: string | null }>(
      'SELECT failure_reason FROM pr_insights WHERE workspace_id = $1',
      [workspaceId],
    );
    expect(rows[0]!.failure_reason).toMatch(/complexity score outside 1 to 5/);
  });

  it('keeps the previous insight when the new run never delivers', async () => {
    const { workspaceId, pullRequestIds } = await scenario();
    await firstInsight(workspaceId);
    await generateInsights(db(), workspaceId, deps(new FakeBatchProvider()), { pullRequestIds });

    // The batch is abandoned. The claim expires, and what it was covering is still there.
    await db().query('UPDATE pr_insights SET dispatched_at = $1', [
      new Date(Date.now() - INSIGHT_RUN_TTL_MS.batch - 60_000),
    ]);

    const row = await stored(workspaceId);
    expect(row.status).toBe('insighted');
    expect(row.complexity_score).toBe(3);
    // And it can be asked for again, rather than being stranded by the run that failed it.
    expect(await isClaimed(db(), workspaceId, pullRequestIds[0]!)).toBe(false);
  });

  it('never re-analyzes a score an owner set by hand', async () => {
    const { workspaceId, pullRequestIds } = await scenario();
    await firstInsight(workspaceId);
    const owner = await seedUser(db(), { login: 'owner' });
    await overrideComplexity(db(), workspaceId, pullRequestIds[0]!, 5, owner.id);

    const provider = new FakeSyncProvider((customId) => ({
      customId,
      status: 'ok' as const,
      value: { ...SCORED, complexity: 1 },
    }));
    const outcome = await generateInsights(db(), workspaceId, deps(provider), { pullRequestIds });

    expect(outcome.dispatched).toBe(0);
    expect((await stored(workspaceId)).complexity_score).toBe(5);
  });
});

describe('progress on the batch path', () => {
  it('enqueues its successor from what the pass dispatched, not from what it received', async () => {
    const { workspaceId, pullRequestIds } = await scenario(2);
    const provider = new FakeBatchProvider();

    const outcome = await generateInsights(db(), workspaceId, deps(provider, 1), {
      pullRequestIds,
    });

    // A batch delivers nothing by the time `startRun` returns, so a rule that required a result
    // meant a chunk could never chain (design D11).
    expect(outcome).toMatchObject({ dispatched: 1, insighted: 0, more: true });
    const { rows } = await db().query<{ count: number }>(
      `SELECT count(*)::int AS count FROM jobs WHERE type = 'workspace.generate_insights'`,
    );
    expect(rows[0]!.count).toBe(1);
  });

  it('stores a collected result against the claim, even once the pull request has moved on', async () => {
    const { workspaceId, pullRequestIds } = await scenario();
    const provider = new FakeBatchProvider();
    await generateInsights(db(), workspaceId, deps(provider));

    // The pull request is re-pushed between submission and collection, so it is no longer the
    // content the request was built from — but the answer was paid for.
    await seedCommit(db(), {
      workspaceId,
      pullRequestId: pullRequestIds[0]!,
      committedAt: at(6),
      nodeId: 'sha-repushed',
    });
    provider.finished = true;
    provider.outcomes = [{ customId: pullRequestIds[0]!, status: 'ok', value: SCORED }];

    const outcome = await collectInsights(db(), workspaceId, 'batch-1', { provider });

    expect(outcome).toMatchObject({ insighted: 1, failed: 0, dropped: 0 });
    const { rows } = await db().query<{ complexity_score: number; status: string }>(
      'SELECT complexity_score, status FROM pr_insights',
    );
    expect(rows[0]).toEqual({ complexity_score: 3, status: 'insighted' });
    // And it is eligible again, because its content changed — which is the hash's job, not the
    // writer's.
    expect(await listEligible(db(), workspaceId)).toHaveLength(1);
  });

  it('charges the batch path on collection rather than on submission', async () => {
    const { workspaceId, pullRequestIds } = await scenario();
    const provider = new FakeBatchProvider();
    await generateInsights(db(), workspaceId, deps(provider));
    expect(await consumed(workspaceId)).toBe(0);

    provider.finished = true;
    provider.outcomes = [{ customId: pullRequestIds[0]!, status: 'ok', value: SCORED }];
    await collectInsights(db(), workspaceId, 'batch-1', { provider });

    expect(await consumed(workspaceId)).toBe(ESTIMATED_CENTS_PER_INSIGHT);
  });
});
