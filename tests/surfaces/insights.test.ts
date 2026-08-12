/**
 * Insight surfaces (spec: analytics-dashboard, pr-insights).
 *
 * These render on the server, so they can be rendered to a string and read as markup. What is
 * asserted is the honesty the spec asks of them: absence is not a default value, *pending* is not
 * *unavailable*, a partial view says it is partial, an insight is never presented as review
 * feedback, and enabling the feature discloses what it sends.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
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
import { complexitySeries } from '../../src/analysis/series';
import { listPullRequests } from '../../src/analysis/aggregate';
import { ComplexityView } from '../../src/ui/metric-charts';
import { UNAVAILABLE } from '../../src/ui/format';
import type { ComplexityBucket } from '../../src/analysis/series';
import {
  claimInsights,
  insightState,
  listEligible,
  overrideComplexity,
  recordInsight,
  saveInsightSettings,
  INSIGHT_RUN_TTL_MS,
} from '../../src/insights/store';
import { AccessDeniedError, type WorkspaceAccess } from '../../src/auth/access';
import {
  correctComplexity,
  setClassificationEnabled,
  setInsightsEnabled,
} from '../../src/surfaces/ai-actions';
import { complexityDisplay } from '../../src/surfaces/pull-request-row';
import { countJobs } from '../../src/jobs/queue';
import type { PullRequestListItem } from '../../src/analysis/aggregate';

/** A resolved access, as the request context would hand it to an action. */
function accessFor(workspaceId: string, userId: string, role: 'owner' | 'member'): WorkspaceAccess {
  return {
    workspaceId,
    user: {
      id: userId,
      githubUserId: 1,
      githubNodeId: 'U_1',
      login: 'member',
      name: null,
      avatarUrl: null,
    },
    role,
    visibleRepositories: [],
    visibleRepositoryIds: [],
  };
}

/** A list row with no insight, as `listPullRequests` returns one. */
const LIST_ROW: PullRequestListItem = {
  id: 'pr-1',
  number: 1,
  title: 'a change',
  url: null,
  state: 'merged',
  repositoryFullName: 'acme/repo',
  authorLogin: 'ada',
  authorContributorId: null,
  mergedAt: null,
  openedAt: new Date(0),
  cycleTimeSeconds: null,
  timeToFirstReviewSeconds: null,
  additions: null,
  deletions: null,
  filesChanged: null,
  sizeBucket: null,
  complexityScore: null,
  complexityBand: null,
  description: null,
  scoreRationale: null,
  diffTruncated: false,
  complexityCorrected: false,
  insightFailureReason: null,
  insightStatus: null,
  insightInFlight: false,
  insightRequested: false,
};

const db = databaseFixture();

function complexityBucket(overrides: Partial<ComplexityBucket> & { label: string }): ComplexityBucket {
  return {
    start: new Date('2026-05-01T00:00:00Z'),
    end: new Date('2026-05-02T00:00:00Z'),
    insighted: 0,
    withoutInsight: 0,
    byBand: {},
    shares: null,
    ...overrides,
  };
}

async function scenario() {
  const workspace = await seedWorkspace(db());
  const repository = await seedRepository(db(), workspace.id);
  const author = await seedContributor(db(), workspace.id, { login: 'ada' });
  return { workspaceId: workspace.id, repositoryId: repository.id, author };
}

async function seedPr(
  workspaceId: string,
  repositoryId: string,
  authorContributorId: string,
  title = 'Fix the rate limiter',
) {
  const pr = await seedPullRequest(db(), {
    workspaceId,
    repositoryId,
    authorContributorId,
    title,
    body: 'Corrects an off-by-one.',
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

describe('the pull request list row', () => {
  it('carries the band and the description when there is an insight', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedPr(workspaceId, repositoryId, author.id);
    const [input] = await listEligible(db(), workspaceId);
    await recordInsight(db(), workspaceId, input!, {
      status: 'insighted',
      score: 4,
      description: 'Rewrites the token bucket to refill on read.',
      rationale: 'Changes an invariant several call sites depend on.',
      diffTruncated: false,
    });

    const [row] = await listPullRequests(
      workspaceScope(db(), workspaceId),
      { period: { start: BASE_TIME, end: at(24), label: 'a day' }, repositoryIds: [repositoryId] },
      {},
    );

    expect(row).toMatchObject({
      complexityScore: 4,
      complexityBand: 'high',
      description: 'Rewrites the token bucket to refill on read.',
      scoreRationale: 'Changes an invariant several call sites depend on.',
      diffTruncated: false,
      complexityCorrected: false,
    });
  });

  it('leaves every insight field null when there is none, and every other column intact', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedPr(workspaceId, repositoryId, author.id);

    const [row] = await listPullRequests(
      workspaceScope(db(), workspaceId),
      { period: { start: BASE_TIME, end: at(24), label: 'a day' }, repositoryIds: [repositoryId] },
      {},
    );

    expect(row).toMatchObject({
      complexityScore: null,
      complexityBand: null,
      description: null,
      diffTruncated: false,
      complexityCorrected: false,
    });
    // Absence is not a default: nothing was substituted, and the deterministic columns are there.
    expect(row!.title).toBe('Fix the rate limiter');
    expect(row!.additions).not.toBeNull();
    expect(row!.sizeBucket).not.toBeNull();
  });

  it('marks a corrected score and a partial view', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    const pr = await seedPr(workspaceId, repositoryId, author.id);
    const [input] = await listEligible(db(), workspaceId);
    await recordInsight(db(), workspaceId, input!, {
      status: 'insighted',
      score: 2,
      description: 'x',
      rationale: 'y',
      diffTruncated: true,
    });

    const scope = {
      period: { start: BASE_TIME, end: at(24), label: 'a day' },
      repositoryIds: [repositoryId],
    };
    expect(
      (await listPullRequests(workspaceScope(db(), workspaceId), scope, {}))[0]!.diffTruncated,
    ).toBe(true);

    const owner = await seedUser(db(), { login: 'owner' });
    await overrideComplexity(db(), workspaceId, pr.id, 5, owner.id);

    const [corrected] = await listPullRequests(workspaceScope(db(), workspaceId), scope, {});
    expect(corrected).toMatchObject({
      complexityScore: 5,
      complexityBand: 'high',
      complexityCorrected: true,
    });
  });

  /**
   * *Pending* is a dispatched run, not a backlog position (design D12). Under the sweep the row
   * said pending for every pull request the feature had not reached yet; under a request-driven
   * trigger that claim is simply false for the ones nobody asked about.
   */
  it('reads as pending only once a run has been dispatched for it', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedPr(workspaceId, repositoryId, author.id);
    const scope = {
      period: { start: BASE_TIME, end: at(24), label: 'a day' },
      repositoryIds: [repositoryId],
    };

    const [before] = await listPullRequests(workspaceScope(db(), workspaceId), scope, {});
    expect(before!.insightStatus).toBeNull();

    const [input] = await listEligible(db(), workspaceId);
    await claimInsights(db(), workspaceId, 'run-1', [input!]);

    const [after] = await listPullRequests(workspaceScope(db(), workspaceId), scope, {});
    expect(after!.insightStatus).toBe('pending');
    // A claim is not a result: no score is shown for it, and none is invented.
    expect(after!.complexityBand).toBeNull();
  });

  /**
   * The bug this exists to keep fixed. Eligibility expired an abandoned claim; the list did not,
   * and read the stored status raw. So a row whose run had died still said *pending* — and pending
   * renders no control — leaving the one row that most needed re-requesting the one row that could
   * not be. It was not a stuck job. It was two definitions of "in flight", one of which expired.
   */
  it('stops reading as pending once the claim behind it has been abandoned', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedPr(workspaceId, repositoryId, author.id);
    const scope = {
      period: { start: BASE_TIME, end: at(24), label: 'a day' },
      repositoryIds: [repositoryId],
    };

    const [input] = await listEligible(db(), workspaceId);
    await claimInsights(db(), workspaceId, 'run-1', [input!]);

    // Still within the run TTL: the run may yet deliver, and nothing should be asked twice.
    const [held] = await listPullRequests(workspaceScope(db(), workspaceId), scope, {});
    expect(held!.insightStatus).toBe('pending');
    expect(complexityDisplay(held!, { canRequest: true })).toMatchObject({
      kind: 'pending',
      canAnalyze: false,
    });

    await db().query('UPDATE pr_insights SET dispatched_at = $1', [
      new Date(Date.now() - INSIGHT_RUN_TTL_MS - 60_000),
    ]);

    // Past it: the same rule eligibility applies, applied here. The row reports that nothing has
    // been asked, and offers the control that asks.
    const [expired] = await listPullRequests(workspaceScope(db(), workspaceId), scope, {});
    expect(expired!.insightStatus).toBeNull();
    expect(complexityDisplay(expired!, { canRequest: true })).toMatchObject({
      kind: 'absent',
      canAnalyze: true,
    });

    // The two agree, which is the whole point: what the list shows and what a request would find.
    expect(await listEligible(db(), workspaceId)).toHaveLength(1);
  });

  it('does not rewrite a status that was actually delivered', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedPr(workspaceId, repositoryId, author.id);
    const scope = {
      period: { start: BASE_TIME, end: at(24), label: 'a day' },
      repositoryIds: [repositoryId],
    };

    const [input] = await listEligible(db(), workspaceId);
    await claimInsights(db(), workspaceId, 'run-1', [input!]);
    await db().query(
      `UPDATE pr_insights SET status = 'failed', failure_reason = 'provider said no',
              dispatched_at = $1`,
      [new Date(Date.now() - INSIGHT_RUN_TTL_MS - 60_000)],
    );

    // Age expires a claim, not an answer. A failure that old is still a failure.
    const [row] = await listPullRequests(workspaceScope(db(), workspaceId), scope, {});
    expect(row!.insightStatus).toBe('failed');
    expect(row!.insightFailureReason).toBe('provider said no');
  });

  /** An owner watching the in-flight count saw a queue that was not moving because it was not one. */
  it('leaves an abandoned claim out of the count an owner reads as in flight', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedPr(workspaceId, repositoryId, author.id);

    const [input] = await listEligible(db(), workspaceId);
    await claimInsights(db(), workspaceId, 'run-1', [input!]);
    expect((await insightState(db(), workspaceId)).pending).toBe(1);

    await db().query('UPDATE pr_insights SET dispatched_at = $1', [
      new Date(Date.now() - INSIGHT_RUN_TTL_MS - 60_000),
    ]);
    expect((await insightState(db(), workspaceId)).pending).toBe(0);
  });
});

/**
 * Which states the analyze control appears in (spec: analytics-dashboard "A viewer can request
 * analysis of a pull request from the list").
 */
describe('the analyze control', () => {
  it('is offered where insights are permitted and withheld where they are not', async () => {
    const { workspaceId } = await scenario();

    // Nothing configured for this deployment: no control, whatever the workspace says.
    expect((await insightState(db(), workspaceId)).canRequest).toBe(false);

    await saveInsightSettings(db(), workspaceId, { enabled: true });
    expect((await insightState(db(), workspaceId)).canRequest).toBe(false);
  });

  it('appears wherever there is something to ask for and nothing in flight', () => {
    const row = (overrides: Partial<PullRequestListItem>) =>
      ({ ...LIST_ROW, ...overrides }) as PullRequestListItem;

    // Permitted, nothing stored, nothing in flight: there is something to ask for.
    expect(complexityDisplay(row({}), { canRequest: true })).toMatchObject({
      kind: 'absent',
      canAnalyze: true,
    });

    // A run is already in flight for this row: asking again would pay twice.
    expect(
      complexityDisplay(row({ insightStatus: 'pending', insightInFlight: true }), {
        canRequest: true,
      }),
    ).toMatchObject({ kind: 'pending', canAnalyze: false });

    // It already carries an insight — which can now be asked for again. A first result that reads
    // wrong used to be permanent for anyone who was not an owner with a score to type.
    expect(
      complexityDisplay(row({ complexityBand: 'high', complexityScore: 4 }), {
        canRequest: true,
      }),
    ).toMatchObject({ kind: 'insight', canAnalyze: true, reanalyzing: false });

    // Except while its own re-analysis is outstanding.
    expect(
      complexityDisplay(
        row({ complexityBand: 'high', complexityScore: 4, insightInFlight: true }),
        { canRequest: true },
      ),
    ).toMatchObject({ kind: 'insight', canAnalyze: false, reanalyzing: true });

    // And never over a correction: that is a decision, not an estimate.
    expect(
      complexityDisplay(
        row({ complexityBand: 'high', complexityScore: 5, complexityCorrected: true }),
        { canRequest: true },
      ),
    ).toMatchObject({ kind: 'insight', canAnalyze: false });

    // Insights are off, or no provider is configured: no control at all.
    expect(complexityDisplay(row({}), { canRequest: false })).toMatchObject({
      kind: 'absent',
      canAnalyze: false,
    });
    expect(
      complexityDisplay(row({ complexityBand: 'low', complexityScore: 1 }), {
        canRequest: false,
      }),
    ).toMatchObject({ kind: 'insight', canAnalyze: false });
  });

  it('is a decision about stored values, and deciding it starts nothing (design D1)', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    const pr = await seedPr(workspaceId, repositoryId, author.id);
    await saveInsightSettings(db(), workspaceId, { enabled: true });

    const scope = workspaceScope(db(), workspaceId);
    const [listed] = await listPullRequests(scope, {
      period: { start: at(-48), end: at(48), label: 'window' },
      repositoryIds: [repositoryId],
    });
    complexityDisplay(listed!, { canRequest: true });

    // Reading the list and deciding what each row offers enqueues nothing: a run happens because
    // somebody asked, never as a side effect of rendering.
    expect(await countJobs(db(), { workspaceId })).toBe(0);
    expect(pr.id).toBeTruthy();
  });
});

describe('the band filter', () => {
  it('contains exactly the band, and excludes pull requests without an insight', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedPr(workspaceId, repositoryId, author.id, 'high one');
    await seedPr(workspaceId, repositoryId, author.id, 'low one');
    await seedPr(workspaceId, repositoryId, author.id, 'no insight');

    for (const input of await listEligible(db(), workspaceId)) {
      if (input.title === 'high one') {
        await recordInsight(db(), workspaceId, input, {
          status: 'insighted',
          score: 5,
          description: 'x',
          rationale: 'y',
          diffTruncated: false,
        });
      }
      if (input.title === 'low one') {
        await recordInsight(db(), workspaceId, input, {
          status: 'insighted',
          score: 1,
          description: 'x',
          rationale: 'y',
          diffTruncated: false,
        });
      }
    }

    const scope = {
      period: { start: BASE_TIME, end: at(24), label: 'a day' },
      repositoryIds: [repositoryId],
    };
    const high = await listPullRequests(workspaceScope(db(), workspaceId), scope, {
      complexity: 'high',
    });
    const low = await listPullRequests(workspaceScope(db(), workspaceId), scope, {
      complexity: 'low',
    });

    expect(high.map((row) => row.title)).toEqual(['high one']);
    // The uninsighted pull request is excluded rather than treated as low.
    expect(low.map((row) => row.title)).toEqual(['low one']);
  });
});

describe('the distribution', () => {
  it('computes over the insighted subset and reports how many have none', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    for (const title of ['a', 'b', 'c', 'd']) await seedPr(workspaceId, repositoryId, author.id, title);
    const eligible = await listEligible(db(), workspaceId);
    for (const [index, input] of eligible.slice(0, 3).entries()) {
      await recordInsight(db(), workspaceId, input, {
        status: 'insighted',
        score: [1, 3, 5][index]!,
        description: 'x',
        rationale: 'y',
        diffTruncated: false,
      });
    }

    const [bucket] = await complexitySeries(
      workspaceScope(db(), workspaceId),
      { period: { start: BASE_TIME, end: at(24), label: 'a day' }, repositoryIds: [repositoryId] },
      { granularity: 'day' },
    );

    expect(bucket!.insighted).toBe(3);
    expect(bucket!.withoutInsight).toBe(1);
    expect(bucket!.byBand).toEqual({ low: 1, medium: 1, high: 1 });
    expect(bucket!.shares).toEqual({ low: 0.333, medium: 0.333, high: 0.333 });
  });

  it('leaves a bucket with no insights absent rather than zero', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedPr(workspaceId, repositoryId, author.id);

    const [bucket] = await complexitySeries(
      workspaceScope(db(), workspaceId),
      { period: { start: BASE_TIME, end: at(24), label: 'a day' }, repositoryIds: [repositoryId] },
      { granularity: 'day' },
    );

    expect(bucket!.insighted).toBe(0);
    // Absent, not a stack of zeros, which would read as "no complex work this week".
    expect(bucket!.shares).toBeNull();
    expect(bucket!.withoutInsight).toBe(1);
  });
});

describe('the distribution chart', () => {
  const buckets = [
    complexityBucket({
      label: '1 May',
      insighted: 4,
      withoutInsight: 2,
      byBand: { low: 2, medium: 1, high: 1 },
      shares: { low: 0.5, medium: 0.25, high: 0.25 },
    }),
    complexityBucket({
      label: '2 May',
      start: new Date('2026-05-02T00:00:00Z'),
      end: new Date('2026-05-03T00:00:00Z'),
      insighted: 0,
      withoutInsight: 3,
    }),
  ];

  it('states how many have no insight and never presents itself as review feedback', () => {
    const markup = renderToStaticMarkup(
      ComplexityView({ buckets, availability: 'running', drillThrough: '/w/x/pulls?period=30' }),
    );

    // 4 analyzed of 9 merged across the two buckets, stated as a sample rather than as a
    // distribution with a caveat (design R11, spec: "Most of a bucket has no insight").
    expect(markup).toContain('4 of 9 merged pull request(s) in this period analyzed');
    expect(markup).toContain('Too few to describe the period');
    // And per bucket, so a bucket analyzed 4 of 6 is distinguishable from one analyzed 0 of 3.
    expect(markup).toContain('Analyzed per bucket');
    expect(markup).toContain('not review feedback');
  });

  it('drills through from a band to exactly that band', () => {
    const markup = renderToStaticMarkup(
      ComplexityView({ buckets, availability: 'running', drillThrough: '/w/x/pulls?period=30' }),
    );

    expect(markup).toContain('complexity=high');
    expect(markup).toContain('from=2026-05-01T00:00:00.000Z');
  });

  it('says which of off, unconfigured, and unavailable applies', () => {
    const off = renderToStaticMarkup(
      ComplexityView({ buckets, availability: 'off', settingsHref: '/w/x/settings' }),
    );
    expect(off).toContain('Insights are off for this workspace');
    expect(off).toContain('Every other metric on this page is unaffected');
    expect(off).toContain('/w/x/settings');

    const unconfigured = renderToStaticMarkup(
      ComplexityView({ buckets, availability: 'unconfigured' }),
    );
    expect(unconfigured).toContain('No model provider is configured');
    // Distinct from off, and offering no settings link, because settings cannot fix it.
    expect(unconfigured).not.toContain('Insights are off');

    const unavailable = renderToStaticMarkup(
      ComplexityView({ buckets, availability: 'unavailable' }),
    );
    // What this state is — every attempt failed — rather than a diagnosis nothing checked. The
    // reason each attempt failed is stored per row, and that is where it is read.
    expect(unavailable).toContain('Every analysis attempted so far has failed');
    expect(unavailable).not.toContain('not responding');
  });

  it('renders an absent bucket as unavailable rather than as zero', () => {
    const markup = renderToStaticMarkup(
      ComplexityView({ buckets: [buckets[1]!], availability: 'running' }),
    );

    expect(markup).toContain(UNAVAILABLE);
    expect(markup).not.toMatch(/>0%</);
  });
});

describe('the owner-only correction', () => {
  it('rejects a non-owner server-side', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    const pr = await seedPr(workspaceId, repositoryId, author.id);
    const member = await seedUser(db(), { login: 'member' });

    // A member reaches the correction and is refused. The store itself does not authorize; this
    // is the layer that does, and it is now a function rather than a rule inside a server action.
    await expect(
      correctComplexity(db(), accessFor(workspaceId, member.id, 'member'), {
        pullRequestId: pr.id,
        score: 4,
        correctedBy: member.id,
      }),
    ).rejects.toBeInstanceOf(AccessDeniedError);

    // So is turning either feature on.
    await expect(
      setInsightsEnabled(db(), accessFor(workspaceId, member.id, 'member'), true),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      setClassificationEnabled(db(), accessFor(workspaceId, member.id, 'member'), true),
    ).rejects.toBeInstanceOf(AccessDeniedError);

    // And the write it guards behaves as specified once reached.
    await overrideComplexity(db(), workspaceId, pr.id, 4, member.id);
    const { rows } = await db().query<{ complexity_band: string; human_corrected: boolean }>(
      'SELECT complexity_band, human_corrected FROM pr_insights',
    );
    expect(rows[0]).toEqual({ complexity_band: 'high', human_corrected: true });
  });
});

describe('the disclosure at the enable control', () => {
  it('states that turning insights on sends diffs to the provider, and names it', async () => {
    const { readFileSync } = await import('node:fs');
    const page = readFileSync('app/w/[workspaceId]/settings/page.tsx', 'utf8');

    expect(page).toContain('sends the content of this workspace');
    expect(page).toContain('pull request diffs to');
    expect(page).toContain('providerEndpoint');
    // The disclosure sits with the control that causes it, and the control is on/off only —
    // no numeric field an owner has to reason about.
    expect(page).toMatch(/notice-warn[\s\S]*FeatureToggle[\s\S]*AI Insights/);
    expect(page).not.toMatch(/type="number"/);
    // And the distinction the spec asks for is on the page for both features.
    expect(page).toContain('AVAILABILITY_COPY');
    expect(page).toContain('No model provider is configured for this deployment');
    expect(page).toContain('Turned off for this workspace');
  });
});
