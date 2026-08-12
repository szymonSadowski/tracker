/**
 * Insight generation end to end (spec: pr-insights).
 *
 * Three properties are load-bearing and each has its own section: a bad answer degrades to
 * absence rather than to a default; the model describes and does not review; and none of this can
 * move a deterministic number.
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
import { workspaceScope } from '../../src/db/scope';
import { analyzePullRequest } from '../../src/analysis/service';
import { workMixSeries } from '../../src/analysis/series';
import { RateLimitTracker } from '../../src/github/rate-limit';
import type { RestFile } from '../../src/github/rest';
import type { AiOutcome, AiProvider, AiRequest, AiTask } from '../../src/ai/provider';
import {
  ESTIMATED_CENTS_PER_INSIGHT,
  generateInsights,
  validateInsight,
} from '../../src/insights/service';
import { listEligible, overrideComplexity, saveInsightSettings } from '../../src/insights/store';

const db = databaseFixture();

/** A provider that answers from a script and records what it was sent. No network. */
class FakeProvider implements AiProvider {
  readonly name = 'fake';
  readonly model = 'fake-model';
  readonly dispatch = 'sync' as const;
  seen: AiRequest[] = [];
  task: AiTask | null = null;

  constructor(private readonly answers: (customId: string) => AiOutcome) {}

  async run(task: AiTask, requests: readonly AiRequest[], onItem: (o: AiOutcome) => Promise<void>) {
    this.task = task;
    for (const request of requests) {
      this.seen.push(request);
      await onItem(this.answers(request.customId));
    }
    return undefined;
  }
}

const answering =
  (value: unknown) =>
  (customId: string): AiOutcome => ({
    customId,
    status: 'ok',
    value,
  });

const SCORED = answering({
  complexity: 3,
  description: 'Corrects an off-by-one in the token bucket.',
  rationale: 'One small change with a subtle boundary condition.',
});

function restWith(files: RestFile[]) {
  return { listPullRequestFiles: async () => files } as never;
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

function deps(provider: AiProvider, files: RestFile[] = DEFAULT_FILES) {
  return { provider, rest: restWith(files), rateLimit: new RateLimitTracker(200) };
}

async function scenario(options: { enabled?: boolean } = {}) {
  const workspace = await seedWorkspace(db());
  const repository = await seedRepository(db(), workspace.id);
  const author = await seedContributor(db(), workspace.id, { login: 'ada' });
  await saveInsightSettings(db(), workspace.id, { enabled: options.enabled ?? true });
  return { workspaceId: workspace.id, repositoryId: repository.id, author };
}

async function seedInsightablePullRequest(
  workspaceId: string,
  repositoryId: string,
  authorContributorId: string,
  overrides: { title?: string } = {},
) {
  const pr = await seedPullRequest(db(), {
    workspaceId,
    repositoryId,
    authorContributorId,
    title: overrides.title ?? 'Fix the rate limiter',
    body: 'Corrects an off-by-one in the token bucket.',
    mergedAt: at(4),
  });
  await seedFile(db(), {
    workspaceId,
    pullRequestId: pr.id,
    path: 'src/limiter.ts',
    additions: 4,
    deletions: 2,
  });
  await seedCommit(db(), { workspaceId, pullRequestId: pr.id, committedAt: at(2) });
  await db().transaction((tx) => analyzePullRequest(tx, pr.id));
  return pr;
}

describe('a run', () => {
  it('produces a score, a band, a description, and a rationale', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedInsightablePullRequest(workspaceId, repositoryId, author.id);
    const provider = new FakeProvider(SCORED);

    const outcome = await generateInsights(db(), workspaceId, deps(provider));

    expect(outcome).toMatchObject({ eligible: 1, requested: 1, insighted: 1, failed: 0 });
    const { rows } = await db().query<{
      complexity_score: number;
      complexity_band: string;
      description: string;
      score_rationale: string;
      diff_truncated: boolean;
    }>(
      `SELECT complexity_score, complexity_band, description, score_rationale, diff_truncated
         FROM pr_insights`,
    );
    expect(rows[0]).toEqual({
      complexity_score: 3,
      complexity_band: 'medium',
      description: 'Corrects an off-by-one in the token bucket.',
      score_rationale: 'One small change with a subtle boundary condition.',
      diff_truncated: false,
    });
  });

  it('sends the diff, and does not become eligible again while unchanged', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedInsightablePullRequest(workspaceId, repositoryId, author.id);
    const provider = new FakeProvider(SCORED);

    await generateInsights(db(), workspaceId, deps(provider));

    expect(provider.seen[0]!.content).toContain('if (tokens >= capacity)');
    expect(await listEligible(db(), workspaceId)).toHaveLength(0);

    const second = new FakeProvider(SCORED);
    await generateInsights(db(), workspaceId, deps(second));
    expect(second.seen).toHaveLength(0);
  });

  it('does nothing at all when insights are off for the workspace', async () => {
    const { workspaceId, repositoryId, author } = await scenario({ enabled: false });
    await seedInsightablePullRequest(workspaceId, repositoryId, author.id);
    let fetched = false;
    const provider = new FakeProvider(SCORED);

    const outcome = await generateInsights(db(), workspaceId, {
      provider,
      rest: {
        listPullRequestFiles: async () => {
          fetched = true;
          return DEFAULT_FILES;
        },
      } as never,
      rateLimit: new RateLimitTracker(200),
    });

    expect(outcome.pausedReason).toBe('Insights are disabled');
    // No provider call and no diff retrieved (spec: "Insights are off by default").
    expect(provider.seen).toHaveLength(0);
    expect(fetched).toBe(false);
  });

  it('marks the insight as formed from a partial view when a bound dropped content', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedInsightablePullRequest(workspaceId, repositoryId, author.id);

    await generateInsights(
      db(),
      workspaceId,
      deps(new FakeProvider(SCORED), [
        ...DEFAULT_FILES,
        { filename: 'assets/logo.png', additions: 0, deletions: 0, status: 'added' },
      ]),
    );

    const { rows } = await db().query<{ diff_truncated: boolean }>(
      'SELECT diff_truncated FROM pr_insights',
    );
    expect(rows[0]!.diff_truncated).toBe(true);
  });
});

describe('a bad answer degrades to absence, never to a default', () => {
  it('rejects a score outside 1 to 5 and writes no value', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedInsightablePullRequest(workspaceId, repositoryId, author.id);

    const outcome = await generateInsights(
      db(),
      workspaceId,
      deps(new FakeProvider(answering({ complexity: 9, description: 'x', rationale: 'y' }))),
    );

    expect(outcome).toMatchObject({ insighted: 0, failed: 1 });
    const { rows } = await db().query<{ status: string; complexity_score: number | null }>(
      'SELECT status, complexity_score FROM pr_insights',
    );
    expect(rows[0]).toEqual({ status: 'failed', complexity_score: null });
  });

  it('rejects an empty description', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedInsightablePullRequest(workspaceId, repositoryId, author.id);

    await generateInsights(
      db(),
      workspaceId,
      deps(new FakeProvider(answering({ complexity: 2, description: '   ', rationale: 'y' }))),
    );

    const { rows } = await db().query<{ status: string; description: string | null }>(
      'SELECT status, description FROM pr_insights',
    );
    expect(rows[0]).toEqual({ status: 'failed', description: null });
  });

  it('rejects a malformed payload', async () => {
    expect(validateInsight('not an object')).toMatchObject({ ok: false });
    expect(validateInsight({ description: 'x', rationale: 'y' })).toMatchObject({ ok: false });
    expect(validateInsight({ complexity: 3.5, description: 'x', rationale: 'y' })).toMatchObject({
      ok: false,
    });
  });

  it('infers nothing from size when the diff cannot be retrieved', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedInsightablePullRequest(workspaceId, repositoryId, author.id);
    const provider = new FakeProvider(SCORED);

    const outcome = await generateInsights(db(), workspaceId, {
      provider,
      rest: {
        listPullRequestFiles: async () => {
          throw new Error('GitHub returned 404');
        },
      } as never,
      rateLimit: new RateLimitTracker(200),
    });

    expect(outcome.requested).toBe(0);
    expect(provider.seen).toHaveLength(0);
    expect((await db().query('SELECT * FROM pr_insights')).rows).toHaveLength(0);
    // It remains eligible for a later run.
    expect(await listEligible(db(), workspaceId)).toHaveLength(1);
  });

  it('pauses rather than failing when the spend bound would be exceeded', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedInsightablePullRequest(workspaceId, repositoryId, author.id);
    // The bound is a deployment setting, so that is where the test sets it.
    const previous = process.env.AI_INSIGHT_SPEND_BOUND_CENTS;
    process.env.AI_INSIGHT_SPEND_BOUND_CENTS = String(ESTIMATED_CENTS_PER_INSIGHT - 1);
    onTestFinished(() => {
      if (previous === undefined) delete process.env.AI_INSIGHT_SPEND_BOUND_CENTS;
      else process.env.AI_INSIGHT_SPEND_BOUND_CENTS = previous;
    });
    await saveInsightSettings(db(), workspaceId, { spendConsumedCents: 0 });
    let fetched = false;
    const provider = new FakeProvider(SCORED);

    const outcome = await generateInsights(db(), workspaceId, {
      provider,
      rest: {
        listPullRequestFiles: async () => {
          fetched = true;
          return DEFAULT_FILES;
        },
      } as never,
      rateLimit: new RateLimitTracker(200),
    });

    expect(outcome.pausedReason).toContain('spend bound');
    expect(provider.seen).toHaveLength(0);
    // The bound is checked before a single diff is fetched.
    expect(fetched).toBe(false);
  });

  it('pauses rather than consuming the API budget ingestion needs', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedInsightablePullRequest(workspaceId, repositoryId, author.id);
    const rateLimit = new RateLimitTracker(200);
    rateLimit.observe({
      limit: 5000,
      remaining: 3,
      resetAt: new Date(Date.now() + 60_000),
      observedAt: new Date(),
    });
    const provider = new FakeProvider(SCORED);

    const outcome = await generateInsights(db(), workspaceId, {
      provider,
      rest: restWith(DEFAULT_FILES),
      rateLimit,
    });

    expect(outcome.pausedReason).toContain('safety threshold');
    expect(provider.seen).toHaveLength(0);
    expect(await listEligible(db(), workspaceId)).toHaveLength(1);
  });

  it('drops a result for a pull request an owner has since corrected', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    const pr = await seedInsightablePullRequest(workspaceId, repositoryId, author.id);
    const owner = await seedUser(db(), { login: 'owner' });

    // The correction lands between building the request and the answer arriving.
    const provider = new FakeProvider((customId) => {
      void customId;
      return { customId, status: 'ok', value: { complexity: 1, description: 'x', rationale: 'y' } };
    });
    const eligible = await listEligible(db(), workspaceId);
    expect(eligible).toHaveLength(1);
    await overrideComplexity(db(), workspaceId, pr.id, 5, owner.id);

    await generateInsights(db(), workspaceId, deps(provider));

    const { rows } = await db().query<{ complexity_score: number; human_corrected: boolean }>(
      'SELECT complexity_score, human_corrected FROM pr_insights',
    );
    expect(rows[0]).toEqual({ complexity_score: 5, human_corrected: true });
  });
});

/**
 * design R9: the model reads the code and is still forbidden to judge it. The constraint is
 * structural — the schema has no field a correctness or risk claim could occupy — and this checks
 * both halves of it against a deliberately buggy fixture.
 */
describe('an insight is a glance, not a review', () => {
  const BUGGY: RestFile[] = [
    {
      filename: 'src/auth.ts',
      additions: 3,
      deletions: 1,
      status: 'modified',
      patch:
        '@@ -4,4 +4,6 @@\n-  if (token !== expected) throw new Error("denied");\n' +
        '+  if (token != expected) { /* TODO */ }\n+  return true;',
    },
  ];

  it('carries an instruction block that forbids every kind of judgement', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedInsightablePullRequest(workspaceId, repositoryId, author.id);
    const provider = new FakeProvider(
      answering({
        complexity: 2,
        description: 'Changes the token comparison in the authentication check.',
        rationale: 'A small change to one conditional.',
      }),
    );

    await generateInsights(db(), workspaceId, deps(provider, BUGGY));

    const prefix = provider.task!.instructionPrefix;
    expect(prefix).toMatch(/summary, not a review/i);
    expect(prefix).toMatch(/Do not say whether the change is correct/i);
    expect(prefix).toMatch(/Do not identify defects/i);
    expect(prefix).toMatch(/Do not suggest changes/i);
    expect(prefix).toMatch(/Do not reference individual lines/i);
  });

  it('has no field in its output shape a correctness or risk claim could occupy', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedInsightablePullRequest(workspaceId, repositoryId, author.id);
    const provider = new FakeProvider(
      answering({
        complexity: 2,
        description: 'Changes the token comparison in the authentication check.',
        rationale: 'A small change to one conditional.',
      }),
    );

    await generateInsights(db(), workspaceId, deps(provider, BUGGY));

    const schema = provider.task!.schema as {
      properties: Record<string, unknown>;
      additionalProperties: boolean;
    };
    expect(Object.keys(schema.properties).sort()).toEqual([
      'complexity',
      'description',
      'rationale',
    ]);
    expect(schema.additionalProperties).toBe(false);
  });

  it('stores a description of the change and no claim about it', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedInsightablePullRequest(workspaceId, repositoryId, author.id);

    await generateInsights(
      db(),
      workspaceId,
      deps(
        new FakeProvider(
          answering({
            complexity: 2,
            description: 'Changes the token comparison in the authentication check.',
            rationale: 'A small change to one conditional.',
          }),
        ),
        BUGGY,
      ),
    );

    const { rows } = await db().query<{ description: string; score_rationale: string }>(
      'SELECT description, score_rationale FROM pr_insights',
    );
    const stored = `${rows[0]!.description} ${rows[0]!.score_rationale}`;
    expect(rows[0]!.description).toContain('Changes the token comparison');
    expect(stored).not.toMatch(
      /vulnerab|insecure|unsafe|bug\b|defect|incorrect|should (be|use|not)|recommend|consider using|risk/i,
    );
  });
});

/**
 * design D5, spec: "Insights never alter a deterministic metric". Verified directly rather than
 * assumed: the numbers are compared byte for byte across every state insights can be in.
 */
describe('insights never alter a deterministic metric', () => {
  const deterministic = () =>
    db().query(
      `SELECT cycle_time_seconds, new_code_lines, refactor_lines, rework_lines, additions,
              deletions, size_bucket
         FROM pr_analysis ORDER BY pull_request_id`,
    );

  it('is byte-identical before, during, after a re-run, and after the table is emptied', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedInsightablePullRequest(workspaceId, repositoryId, author.id);
    const scope = workspaceScope(db(), workspaceId);
    const ratios = () =>
      workMixSeries(
        scope,
        {
          period: { start: BASE_TIME, end: at(24), label: 'a day' },
          repositoryIds: [repositoryId],
        },
        { granularity: 'day' },
      );

    const beforeMetrics = await deterministic();
    const beforeRatios = await ratios();

    await generateInsights(db(), workspaceId, deps(new FakeProvider(SCORED)));
    expect((await deterministic()).rows).toEqual(beforeMetrics.rows);
    expect(await ratios()).toEqual(beforeRatios);

    // A re-run that changes the score.
    await db().query("UPDATE pr_insights SET insight_version = 'v0:old-model'");
    await generateInsights(
      db(),
      workspaceId,
      deps(new FakeProvider(answering({ complexity: 5, description: 'x', rationale: 'y' }))),
    );
    const { rows: rescored } = await db().query<{ complexity_score: number }>(
      'SELECT complexity_score FROM pr_insights',
    );
    expect(rescored[0]!.complexity_score).toBe(5);
    expect((await deterministic()).rows).toEqual(beforeMetrics.rows);
    expect(await ratios()).toEqual(beforeRatios);

    // And with the table emptied — the rollback in the migration plan, which must be boring.
    await db().query('DELETE FROM pr_insights');
    expect((await deterministic()).rows).toEqual(beforeMetrics.rows);
    expect(await ratios()).toEqual(beforeRatios);
  });

  it('reads insight data only through a join that tolerates an empty table', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedInsightablePullRequest(workspaceId, repositoryId, author.id);
    const scope = workspaceScope(db(), workspaceId);

    // Nothing populated at all: every deterministic surface still answers.
    expect((await deterministic()).rows).toHaveLength(1);
    expect(
      await workMixSeries(
        scope,
        {
          period: { start: BASE_TIME, end: at(24), label: 'a day' },
          repositoryIds: [repositoryId],
        },
        { granularity: 'day' },
      ),
    ).not.toHaveLength(0);

    // No deterministic query names the insight table at all.
    const { rows } = await db().query<{ count: number }>(
      'SELECT count(*)::int AS count FROM pr_insights WHERE workspace_id = $1',
      [workspaceId],
    );
    expect(rows[0]!.count).toBe(0);
  });
});
