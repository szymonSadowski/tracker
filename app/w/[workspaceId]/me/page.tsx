import Link from 'next/link';
import { db } from '@/db/client';
import { workspaceScope } from '@/db/scope';
import { loadWorkspacePage } from '@/ui/page-access';
import {
  allTimePeriod,
  floorToBucket,
  listPullRequests,
  periodOfDays,
  previousPeriod,
  teamMetrics,
  type MetricScope,
} from '@/analysis/aggregate';
import { contributorForUser } from '@/auth/users';
import { syncStatus } from '@/repositories/store';
import {
  Card,
  ColdStart,
  CoverageNotice,
  HistoryDepthNotice,
  MetricCard,
  PeriodSelector,
  Section,
} from '@/ui/components';
import {
  formatCount,
  formatDate,
  formatDuration,
  periodLabel,
  trend,
  UNAVAILABLE,
} from '@/ui/format';
import { chartView } from '@/ui/view-state';
import { GranularitySelector } from '@/ui/charts';
import {
  ChurnChart,
  CommitActivityChart,
  ComplexityTrendChart,
  CumulativeThroughputChart,
  CycleTimePhaseChart,
  DistributionView,
  ThroughputChart,
} from '@/ui/metric-charts';
import {
  complexityTrendSeries,
  mergeEventSeries,
  metricDistribution,
  metricSeries,
} from '@/analysis/series';
import { insightState } from '@/insights/store';
import { loadMetricSettings } from '@/analysis/settings';
import { coverageStart, listCoverage } from '@/repositories/coverage';

/**
 * The personal view: your own pull requests and metrics, compared with your own previous period.
 * It is a self view, not a position in a list (design.md D10).
 */
export default async function PersonalPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<{ period?: string; granularity?: string; churn?: string }>;
}) {
  const { workspaceId } = await params;
  const {
    period: periodParam,
    granularity: granularityParam,
    churn: churnParam,
  } = await searchParams;
  const { access, session } = await loadWorkspacePage(workspaceId);
  const scope = workspaceScope(db(), workspaceId);

  // One reading of the URL, and the source of every link below (see `ui/view-state`). Each
  // control here used to rebuild the query itself, and this surface's granularity chips dropped
  // the churn unit whenever they were used; there is one builder now, so they cannot.
  const view = chartView(`/w/${workspaceId}/me`, {
    period: periodParam,
    granularity: granularityParam,
    churn: churnParam,
  });
  // Resolving all time goes with the other reads rather than before them (design D4).
  const [contributor, status, resolved] = await Promise.all([
    contributorForUser(db(), workspaceId, session.user),
    syncStatus(db(), workspaceId),
    view.period.kind === 'all'
      ? allTimePeriod(scope, { repositoryIds: access.visibleRepositoryIds })
      : Promise.resolve(periodOfDays(view.period.days)),
  ]);

  /**
   * All time over a scope that holds nothing at all is a cold start, not an empty range
   * (spec: "All time in a workspace with no coverage at all").
   */
  if (resolved === null) {
    return (
      <main>
        <h1>My work</h1>
        <ColdStart title="No pull request history yet">
          All time covers the history this workspace holds, and nothing has been ingested yet for
          the repositories visible to you.
        </ColdStart>
      </main>
    );
  }

  // Floored to the granularity's bucket boundary, so a long series does not open on a partial
  // bucket (design D2).
  const period = floorToBucket(resolved, view.granularity);
  const coverage = {
    periodStart: period.start,
    coverageStart: status.coverageStart,
    historySyncing: status.historySyncing,
    historySyncHref: access.role === 'owner' ? `/w/${workspaceId}/settings` : undefined,
  };

  if (!contributor) {
    return (
      <main>
        <h1>My work</h1>
        <PeriodSelector
          selection={view.period}
          label={periodLabel(view.period, period)}
          hrefFor={(option) => view.href({ period: option })}
        />
        <CoverageNotice {...coverage} />
        {view.period.kind === 'all' ? (
          <HistoryDepthNotice
            coverage={status.coverage}
            repositoryIds={access.visibleRepositoryIds}
            historySyncing={status.historySyncing}
            historySyncHref={coverage.historySyncHref}
          />
        ) : null}
        <ColdStart title="No activity recorded for your account yet">
          Nothing in the selected repositories has been authored or reviewed by {session.user.login}{' '}
          within the history we hold. Your work will appear here once it is ingested.
        </ColdStart>
      </main>
    );
  }

  const filter: MetricScope = {
    period,
    repositoryIds: access.visibleRepositoryIds,
    contributorId: contributor.id,
  };
  // The bucket a chart point stands for, as one's own pull requests.
  const drillThrough = view.drillThrough(`/w/${workspaceId}/pulls`, { author: contributor.id });
  // The same rollup layer the team view reads, scoped to one contributor: their own values, with
  // no comparison set (design.md D10). Independent reads go together (design.md D2); the series
  // and the distribution wait only because they need the settings.
  const [current, earlier, pullRequests, settings, coverageRecords, insights] = await Promise.all([
    teamMetrics(scope, filter),
    teamMetrics(scope, { ...filter, period: previousPeriod(period) }),
    listPullRequests(scope, filter, { pageSize: 50 }),
    loadMetricSettings(db(), workspaceId),
    listCoverage(db(), workspaceId, { repositoryIds: access.visibleRepositoryIds }),
    // Stored counts and configuration. Rendering this page triggers no generation (design D1).
    insightState(db(), workspaceId),
  ]);
  const granularity = view.granularity;
  const churnAbsolute = view.churnAbsolute;
  const churnCoverage = coverageStart(
    coverageRecords.filter((record) => record.dataClass === 'file_diffs'),
    access.visibleRepositoryIds,
  );
  const [buckets, churnBuckets, sizeDistribution, mergeEvents, complexityTrend] = await Promise.all(
    [
      metricSeries(scope, filter, {
        granularity,
        settings,
        coverageStart: status.coverageStart,
      }),
      // Churn coverage lags pull request coverage while the file fill-in runs, as on the team view.
      metricSeries(scope, filter, {
        granularity,
        settings,
        coverageStart: churnCoverage.start,
      }),
      metricDistribution(scope, filter, { metric: 'size', settings }),
      // The same merges the tile counts, as individual events rather than bucket totals.
      mergeEventSeries(scope, filter, { settings, coverageStart: status.coverageStart }),
      // Scoped to this contributor, like every other series here: their own work, no comparison set.
      insights.availability === 'running'
        ? complexityTrendSeries(scope, filter, { granularity, settings })
        : Promise.resolve([]),
    ],
  );

  const mergedTrend = trend(current.mergedCount, earlier.mergedCount);
  const cycleTrend = trend(current.cycleTime.median, earlier.cycleTime.median);

  return (
    <main>
      <h1>My work</h1>
      <p className="muted">Signed in as {session.user.login}</p>
      <PeriodSelector
        selection={view.period}
        label={periodLabel(view.period, period)}
        hrefFor={(option) => view.href({ period: option })}
      />
      <CoverageNotice {...coverage} />
      {view.period.kind === 'all' ? (
        <HistoryDepthNotice
          coverage={status.coverage}
          repositoryIds={access.visibleRepositoryIds}
          historySyncing={status.historySyncing}
          historySyncHref={coverage.historySyncHref}
        />
      ) : null}

      <div className="cards">
        <Card
          label="Merged pull requests"
          value={formatCount(current.mergedCount)}
          note={mergedTrend.label}
        />
        <MetricCard label="Median cycle time" summary={current.cycleTime} format={formatDuration} />
        <Card label="Cycle time trend" value={cycleTrend.label} />
        <MetricCard
          label="Median time to first review"
          summary={current.timeToFirstReview}
          format={formatDuration}
        />
      </div>

      <Section
        title="Your trends"
        aside={
          <GranularitySelector
            granularity={granularity}
            hrefFor={(option) => view.href({ granularity: option })}
          />
        }
      >
        {/*
         * These charts take drill-through, the churn coverage statement, and the shares/lines
         * toggle — facts about the data, which a person is as entitled to about their own work as
         * a team is about theirs — and deliberately take no `benchmark`, `reworkThreshold`, or
         * `refactorThreshold`. A published tier is an industry norm, and `docs/dignity-review.md`
         * holds that the only comparison offered to an individual is against their own previous
         * period, never against a colleague or a norm. The asymmetry with the team view is the
         * rule, not an oversight; `tests/surfaces/dignity.test.ts` fails if it is "fixed".
         */}
        {/*
         * Counts, not a rate. At this scope the contributor denominator is the viewer's own
         * tenure fraction, so a "per contributor" figure would divide their work by themselves
         * and match nothing else on the page (design.md D8).
         */}
        <ThroughputChart buckets={buckets} drillThrough={drillThrough} variant="count" />
        <CumulativeThroughputChart
          data={mergeEvents}
          periodStart={period.start}
          periodEnd={period.end}
          timeZone={settings.timeZone}
          emptyMessage="No pull requests merged in this period. Work happens in different shapes at different times; this is a record, not a target."
        />
        <CycleTimePhaseChart buckets={buckets} drillThrough={drillThrough} />
        <ChurnChart
          buckets={churnBuckets}
          drillThrough={drillThrough}
          absolute={churnAbsolute}
          coveredFrom={churnCoverage.start}
          reworkRecencyDays={settings.reworkRecencyDays}
          toggleHref={view.href({ churn: churnAbsolute ? 'shares' : 'lines' })}
        />
        <CommitActivityChart buckets={buckets} filterNote="Your commits on default branches." />
        {/*
         * Complexity over your own merged pull requests (design D16). A fact about the work, which
         * a person is as entitled to about their own as a team is about theirs — and stated over
         * its denominator, because analysis is requested rather than swept, so the mean covers the
         * pull requests somebody chose to analyze and never claims to cover the rest.
         */}
        <ComplexityTrendChart
          buckets={complexityTrend}
          availability={insights.availability}
          drillThrough={drillThrough}
        />
        <DistributionView
          title="Your pull request size"
          description="Lines changed per merged pull request."
          histogram={sizeDistribution}
          format={(value) => formatCount(value === null ? null : Math.round(value))}
        />
      </Section>

      <Section
        title="Your pull requests"
        aside={
          <Link className="muted" href={drillThrough}>
            Open in the pull request list
          </Link>
        }
      >
        {pullRequests.length === 0 ? (
          <p className="notice">
            You have no merged pull requests in this period. Work happens in different shapes at
            different times; this is a record, not a target.
          </p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Pull request</th>
                <th>Repository</th>
                <th>Merged</th>
                <th>Cycle time</th>
                <th>To first review</th>
              </tr>
            </thead>
            <tbody>
              {pullRequests.map((pullRequest) => (
                <tr key={pullRequest.id}>
                  <td>
                    {pullRequest.url ? (
                      <a href={pullRequest.url} target="_blank" rel="noreferrer">
                        #{pullRequest.number} {pullRequest.title}
                      </a>
                    ) : (
                      <>
                        #{pullRequest.number} {pullRequest.title}
                      </>
                    )}
                  </td>
                  <td>{pullRequest.repositoryFullName}</td>
                  <td className="numeric">{formatDate(pullRequest.mergedAt)}</td>
                  <td
                    className={`numeric${pullRequest.cycleTimeSeconds === null ? ' absent' : ''}`}
                  >
                    {formatDuration(pullRequest.cycleTimeSeconds)}
                  </td>
                  <td
                    className={`numeric${
                      pullRequest.timeToFirstReviewSeconds === null ? ' absent' : ''
                    }`}
                  >
                    {pullRequest.timeToFirstReviewSeconds === null
                      ? UNAVAILABLE
                      : formatDuration(pullRequest.timeToFirstReviewSeconds)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>
    </main>
  );
}
