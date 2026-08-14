import { describe, expect, it } from 'vitest';
import { databaseFixture } from '../helpers/db';
import {
  at,
  BASE_TIME,
  hours,
  seedContributor,
  seedPullRequest,
  seedRepository,
  seedReview,
  seedWorkspace,
} from '../helpers/factories';
import { analyzePullRequest } from '../../src/analysis/service';
import {
  allTimePeriod,
  countPullRequests,
  floorToBucket,
  listPullRequests,
  teamMetrics,
  type MetricScope,
} from '../../src/analysis/aggregate';
import { workspaceScope } from '../../src/db/scope';

const db = databaseFixture();

const period = {
  start: new Date('2026-04-01T00:00:00Z'),
  end: new Date('2026-06-01T00:00:00Z'),
  label: '',
};

async function fixture() {
  const workspace = await seedWorkspace(db());
  const repository = await seedRepository(db(), workspace.id);
  const author = await seedContributor(db(), workspace.id, { login: 'ada' });
  const reviewer = await seedContributor(db(), workspace.id, { login: 'bob' });
  const bot = await seedContributor(db(), workspace.id, { login: 'renovate', isBot: true });
  return { workspace, repository, author, reviewer, bot };
}

async function analyzeAll() {
  const { rows } = await db().query<{ id: string }>('SELECT id FROM pull_requests');
  for (const row of rows) await db().transaction((tx) => analyzePullRequest(tx, row.id));
}

describe('aggregates', () => {
  it('reports medians over the values that exist and how many they cover', async () => {
    const { workspace, repository, author, reviewer } = await fixture();

    // Three merged pull requests; only two were reviewed.
    for (const [index, mergeHours] of [2, 6, 10].entries()) {
      const pr = await seedPullRequest(db(), {
        workspaceId: workspace.id,
        repositoryId: repository.id,
        authorContributorId: author.id,
        openedAt: BASE_TIME,
        readyForReviewAt: BASE_TIME,
        mergedAt: at(mergeHours),
      });
      if (index < 2) {
        await seedReview(db(), {
          workspaceId: workspace.id,
          pullRequestId: pr.id,
          reviewerContributorId: reviewer.id,
          submittedAt: at(1),
        });
      }
    }
    await analyzeAll();

    const scope: MetricScope = { period, repositoryIds: [repository.id] };
    const metrics = await teamMetrics(workspaceScope(db(), workspace.id), scope);

    expect(metrics.mergedCount).toBe(3);
    expect(metrics.cycleTime.median).toBe(hours(6));
    expect(metrics.cycleTime.covered).toBe(3);
    // The unreviewed pull request contributes no value and is not counted as zero.
    expect(metrics.timeToFirstReview.median).toBe(hours(1));
    expect(metrics.timeToFirstReview.covered).toBe(2);
    expect(metrics.timeToFirstReview.total).toBe(3);
  });

  it('excludes bot-authored pull requests by default', async () => {
    const { workspace, repository, author, bot } = await fixture();
    await seedPullRequest(db(), {
      workspaceId: workspace.id,
      repositoryId: repository.id,
      authorContributorId: author.id,
      mergedAt: at(4),
    });
    for (let i = 0; i < 5; i++) {
      await seedPullRequest(db(), {
        workspaceId: workspace.id,
        repositoryId: repository.id,
        authorContributorId: bot.id,
        mergedAt: at(1),
      });
    }
    await analyzeAll();

    const scope = workspaceScope(db(), workspace.id);
    expect((await teamMetrics(scope, { period, repositoryIds: [repository.id] })).mergedCount).toBe(
      1,
    );
    expect(
      (await teamMetrics(scope, { period, repositoryIds: [repository.id], includeBots: true }))
        .mergedCount,
    ).toBe(6);
  });

  it('returns exactly the pull requests an aggregate was computed from', async () => {
    const { workspace, repository, author, bot } = await fixture();
    await seedPullRequest(db(), {
      workspaceId: workspace.id,
      repositoryId: repository.id,
      authorContributorId: author.id,
      mergedAt: at(4),
      title: 'counted',
    });
    await seedPullRequest(db(), {
      workspaceId: workspace.id,
      repositoryId: repository.id,
      authorContributorId: bot.id,
      mergedAt: at(4),
      title: 'bot noise',
    });
    // Outside the period.
    await seedPullRequest(db(), {
      workspaceId: workspace.id,
      repositoryId: repository.id,
      authorContributorId: author.id,
      openedAt: new Date('2026-01-01T00:00:00Z'),
      readyForReviewAt: new Date('2026-01-01T00:00:00Z'),
      mergedAt: new Date('2026-01-02T00:00:00Z'),
      title: 'last quarter',
    });
    await analyzeAll();

    const scope = workspaceScope(db(), workspace.id);
    const filter: MetricScope = { period, repositoryIds: [repository.id] };
    const metrics = await teamMetrics(scope, filter);
    const list = await listPullRequests(scope, filter);

    expect(list.map((item) => item.title)).toEqual(['counted']);
    expect(list).toHaveLength(metrics.mergedCount);
  });

  it('sees nothing when no repository is visible to the viewer', async () => {
    const { workspace, repository, author } = await fixture();
    await seedPullRequest(db(), {
      workspaceId: workspace.id,
      repositoryId: repository.id,
      authorContributorId: author.id,
      mergedAt: at(4),
    });
    await analyzeAll();

    const metrics = await teamMetrics(workspaceScope(db(), workspace.id), {
      period,
      repositoryIds: [],
    });

    expect(metrics.mergedCount).toBe(0);
    expect(metrics.cycleTime.median).toBeNull();
  });

  it('keeps one workspace’s aggregates out of another’s', async () => {
    const first = await fixture();
    const second = await fixture();
    for (const context of [first, second]) {
      await seedPullRequest(db(), {
        workspaceId: context.workspace.id,
        repositoryId: context.repository.id,
        authorContributorId: context.author.id,
        mergedAt: at(4),
      });
    }
    await analyzeAll();

    const metrics = await teamMetrics(workspaceScope(db(), first.workspace.id), {
      period,
      // Even handed the other workspace's repository id, the scope keeps it out.
      repositoryIds: [first.repository.id, second.repository.id],
    });

    expect(metrics.mergedCount).toBe(1);
  });
});

/**
 * All time is resolved from the data actually held, not from a coverage column — the two answer
 * different questions and `syncStatus().coverageStart` deliberately answers the other one
 * (design D2).
 */
describe('the all-time period', () => {
  it('begins at the earliest activity the scope holds', async () => {
    const { workspace, repository, author } = await fixture();
    const earliest = new Date('2024-02-11T08:00:00Z');
    for (const mergedAt of [earliest, new Date('2025-06-01T08:00:00Z'), at(4)]) {
      await seedPullRequest(db(), {
        workspaceId: workspace.id,
        repositoryId: repository.id,
        authorContributorId: author.id,
        openedAt: new Date(mergedAt.getTime() - 3600_000),
        readyForReviewAt: new Date(mergedAt.getTime() - 3600_000),
        mergedAt,
      });
    }
    // Coverage says the workspace is fully covered only from much later; all time must not read it.
    await db().query(
      `INSERT INTO repository_coverage (workspace_id, repository_id, data_class, covered_from)
       VALUES ($1, $2, 'pull_requests', $3)`,
      [workspace.id, repository.id, new Date('2026-01-01T00:00:00Z')],
    );
    await analyzeAll();

    const resolved = await allTimePeriod(workspaceScope(db(), workspace.id), {
      repositoryIds: [repository.id],
      now: at(24),
    });

    expect(resolved?.start).toEqual(earliest);
    expect(resolved?.end).toEqual(at(24));
    expect(resolved?.label).toBe('All time');
  });

  it('takes an unmerged pull request’s opening as activity too', async () => {
    const { workspace, repository, author } = await fixture();
    const opened = new Date('2025-03-04T10:00:00Z');
    await seedPullRequest(db(), {
      workspaceId: workspace.id,
      repositoryId: repository.id,
      authorContributorId: author.id,
      state: 'open',
      openedAt: opened,
      mergedAt: null,
    });
    await analyzeAll();

    const resolved = await allTimePeriod(workspaceScope(db(), workspace.id), {
      repositoryIds: [repository.id],
    });

    expect(resolved?.start).toEqual(opened);
  });

  it('resolves to nothing when the scope holds nothing, rather than to an empty range', async () => {
    const { workspace, repository } = await fixture();
    const scope = workspaceScope(db(), workspace.id);

    expect(await allTimePeriod(scope, { repositoryIds: [repository.id] })).toBeNull();
    // No visible repository is the same answer, without asking the database.
    expect(await allTimePeriod(scope, { repositoryIds: [] })).toBeNull();
  });

  it('re-resolves to the new start once coverage is extended', async () => {
    const { workspace, repository, author } = await fixture();
    await seedPullRequest(db(), {
      workspaceId: workspace.id,
      repositoryId: repository.id,
      authorContributorId: author.id,
      mergedAt: at(4),
    });
    await analyzeAll();
    const scope = workspaceScope(db(), workspace.id);
    const before = await allTimePeriod(scope, { repositoryIds: [repository.id] });

    // A history sync brings back something older; nothing is cached, so the next read moves.
    const older = new Date('2023-07-19T06:00:00Z');
    await seedPullRequest(db(), {
      workspaceId: workspace.id,
      repositoryId: repository.id,
      authorContributorId: author.id,
      openedAt: new Date(older.getTime() - 3600_000),
      readyForReviewAt: new Date(older.getTime() - 3600_000),
      mergedAt: older,
    });
    await analyzeAll();

    expect((await allTimePeriod(scope, { repositoryIds: [repository.id] }))?.start).toEqual(older);
    expect(before?.start).toEqual(at(4));
  });

  it('sees only the repositories the viewer may see', async () => {
    const { workspace, repository, author } = await fixture();
    const hidden = await seedRepository(db(), workspace.id, { name: 'hidden' });
    await seedPullRequest(db(), {
      workspaceId: workspace.id,
      repositoryId: repository.id,
      authorContributorId: author.id,
      mergedAt: at(4),
    });
    const older = new Date('2023-01-05T09:00:00Z');
    await seedPullRequest(db(), {
      workspaceId: workspace.id,
      repositoryId: hidden.id,
      authorContributorId: author.id,
      openedAt: new Date(older.getTime() - 3600_000),
      readyForReviewAt: new Date(older.getTime() - 3600_000),
      mergedAt: older,
    });
    await analyzeAll();

    const resolved = await allTimePeriod(workspaceScope(db(), workspace.id), {
      repositoryIds: [repository.id],
    });

    expect(resolved?.start).toEqual(at(4));
  });

  it('floors a start to the bucket boundary the series will draw', () => {
    const range = {
      start: new Date('2024-03-14T11:20:00Z'),
      end: new Date('2026-01-01T00:00:00Z'),
      label: 'All time',
    };

    expect(floorToBucket(range, 'month').start).toEqual(new Date('2024-03-01T00:00:00Z'));
    expect(floorToBucket(range, 'day').start).toEqual(new Date('2024-03-14T00:00:00Z'));
    // Monday, as `date_trunc('week', …)` reads it.
    expect(floorToBucket(range, 'week').start).toEqual(new Date('2024-03-11T00:00:00Z'));
    // Flooring only ever widens the range, so it can never drop a row.
    expect(floorToBucket(range, 'month').end).toEqual(range.end);
  });
});

/**
 * The list is paged rather than capped, and the total is computed through the same predicate as
 * the rows — a total that disagreed with what a page holds would be worse than no total (D5).
 */
describe('paging the pull request list', () => {
  const wide = {
    start: new Date('2026-04-01T00:00:00Z'),
    end: new Date('2026-06-01T00:00:00Z'),
    label: '',
  };

  async function seedMerged(
    context: Awaited<ReturnType<typeof fixture>>,
    count: number,
  ): Promise<void> {
    for (let index = 0; index < count; index++) {
      await seedPullRequest(db(), {
        workspaceId: context.workspace.id,
        repositoryId: context.repository.id,
        authorContributorId: context.author.id,
        // Distinct merge times, so the expected page boundaries are unambiguous.
        mergedAt: at(index + 1),
        title: `pr-${index}`,
      });
    }
    await analyzeAll();
  }

  it('pages through the whole matching set without duplicating or dropping a row', async () => {
    const context = await fixture();
    await seedMerged(context, 12);
    const scope = workspaceScope(db(), context.workspace.id);
    const filter: MetricScope = { period: wide, repositoryIds: [context.repository.id] };

    const pages = await Promise.all(
      [1, 2, 3].map((page) => listPullRequests(scope, filter, { page, pageSize: 5 })),
    );
    const seen = pages.flat().map((item) => item.title);

    expect(pages.map((page) => page.length)).toEqual([5, 5, 2]);
    expect(new Set(seen).size).toBe(12);
    expect(await countPullRequests(scope, filter)).toBe(12);
  });

  it('lists more than the old two hundred row cap', async () => {
    const context = await fixture();
    await seedMerged(context, 3);
    const scope = workspaceScope(db(), context.workspace.id);
    const filter: MetricScope = { period: wide, repositoryIds: [context.repository.id] };

    // The cap is gone: a page size larger than the set is simply the whole set.
    expect(await listPullRequests(scope, filter, { pageSize: 500 })).toHaveLength(3);
  });

  it('counts what it lists, under every filter the list applies', async () => {
    const context = await fixture();
    await seedMerged(context, 4);
    // Open pull requests are matched by the state filter, not by the merged predicate.
    await seedPullRequest(db(), {
      workspaceId: context.workspace.id,
      repositoryId: context.repository.id,
      authorContributorId: context.author.id,
      state: 'open',
      openedAt: at(2),
      mergedAt: null,
    });
    await analyzeAll();
    const scope = workspaceScope(db(), context.workspace.id);
    const filter: MetricScope = { period: wide, repositoryIds: [context.repository.id] };

    const openFilters = { merged: false, state: 'open' as const };
    expect(await countPullRequests(scope, filter, openFilters)).toBe(1);
    expect(await listPullRequests(scope, filter, openFilters)).toHaveLength(1);
    expect(await countPullRequests(scope, filter)).toBe(4);
    // A complexity filter excludes pull requests with no insight rather than treating them as low.
    expect(await countPullRequests(scope, filter, { complexity: 'low' })).toBe(0);
  });

  it('presents a page past the end as empty rather than failing', async () => {
    const context = await fixture();
    await seedMerged(context, 3);
    const scope = workspaceScope(db(), context.workspace.id);
    const filter: MetricScope = { period: wide, repositoryIds: [context.repository.id] };

    expect(await listPullRequests(scope, filter, { page: 40, pageSize: 5 })).toEqual([]);
    // The total is unchanged by asking for a page that does not exist.
    expect(await countPullRequests(scope, filter)).toBe(3);
  });

  it('lists a chart bucket’s own pull requests when the period is narrowed to it', async () => {
    const context = await fixture();
    await seedMerged(context, 6);
    const scope = workspaceScope(db(), context.workspace.id);
    // The window a bucket drill-through carries: merges at hours 3 and 4 fall inside it.
    const bucket = { start: at(3), end: at(5), label: 'bucket' };
    const filter: MetricScope = { period: bucket, repositoryIds: [context.repository.id] };

    const listed = await listPullRequests(scope, filter);

    expect(listed.map((item) => item.title).sort()).toEqual(['pr-2', 'pr-3']);
    expect(await countPullRequests(scope, filter)).toBe(2);
  });
});
