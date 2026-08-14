import { notFound } from 'next/navigation';
import { db } from '@/db/client';
import { workspaceScope } from '@/db/scope';
import { AccessDeniedError, assertMayViewContributor } from '@/auth/access';
import { loadWorkspacePage } from '@/ui/page-access';
import {
  allTimePeriod,
  listPullRequests,
  periodOfDays,
  teamMetrics,
  type MetricScope,
} from '@/analysis/aggregate';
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
import { formatCount, formatDate, formatDuration, periodLabel } from '@/ui/format';
import { chartView } from '@/ui/view-state';

/**
 * Per-contributor detail. Restricted to workspace owners and to the contributor themselves
 * (spec: analytics-dashboard) — a member cannot open a colleague's page.
 */
export default async function ContributorPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string; contributorId: string }>;
  searchParams: Promise<{ period?: string }>;
}) {
  const { workspaceId, contributorId } = await params;
  const { period: periodParam } = await searchParams;
  const { access } = await loadWorkspacePage(workspaceId);

  try {
    await assertMayViewContributor(db(), access, contributorId);
  } catch (error) {
    if (error instanceof AccessDeniedError) notFound();
    throw error;
  }

  const scope = workspaceScope(db(), workspaceId);
  const { rows } = await scope.query<{ login: string }>(
    'SELECT login FROM contributors WHERE workspace_id = :workspace AND id = $1',
    [contributorId],
  );
  const contributor = rows[0];
  if (!contributor) notFound();

  const view = chartView(`/w/${workspaceId}/people/${contributorId}`, { period: periodParam });
  /**
   * Resolved against the whole workspace-visible scope rather than this person's own first pull
   * request, so two people's all-time charts share an x-axis — all time means the workspace's
   * history, not one person's (design D4).
   */
  const period =
    view.period.kind === 'all'
      ? await allTimePeriod(scope, { repositoryIds: access.visibleRepositoryIds })
      : periodOfDays(view.period.days);

  if (period === null) {
    return (
      <main>
        <h1>{contributor.login}</h1>
        <ColdStart title="No pull request history yet">
          All time covers the history this workspace holds, and nothing has been ingested yet for
          the repositories visible to you.
        </ColdStart>
      </main>
    );
  }

  const filter: MetricScope = {
    period,
    repositoryIds: access.visibleRepositoryIds,
    contributorId,
  };
  const [metrics, pullRequests, status] = await Promise.all([
    teamMetrics(scope, filter),
    listPullRequests(scope, filter, { pageSize: 50 }),
    syncStatus(db(), workspaceId),
  ]);

  return (
    <main>
      <h1>{contributor.login}</h1>
      <PeriodSelector
        selection={view.period}
        label={periodLabel(view.period, period)}
        hrefFor={(option) => view.href({ period: option })}
      />
      <CoverageNotice
        periodStart={filter.period.start}
        coverageStart={status.coverageStart}
        historySyncing={status.historySyncing}
        historySyncHref={access.role === 'owner' ? `/w/${workspaceId}/settings` : undefined}
      />
      {view.period.kind === 'all' ? (
        <HistoryDepthNotice
          coverage={status.coverage}
          repositoryIds={access.visibleRepositoryIds}
          historySyncing={status.historySyncing}
          historySyncHref={access.role === 'owner' ? `/w/${workspaceId}/settings` : undefined}
        />
      ) : null}

      <div className="cards">
        <Card label="Merged pull requests" value={formatCount(metrics.mergedCount)} />
        <MetricCard label="Median cycle time" summary={metrics.cycleTime} format={formatDuration} />
        <MetricCard
          label="Median time to first review"
          summary={metrics.timeToFirstReview}
          format={formatDuration}
        />
      </div>

      <Section title="Pull requests">
        {pullRequests.length === 0 ? (
          <p className="notice">No merged pull requests in this period.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Pull request</th>
                <th>Repository</th>
                <th>Merged</th>
                <th>Cycle time</th>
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
                      `#${pullRequest.number} ${pullRequest.title}`
                    )}
                  </td>
                  <td>{pullRequest.repositoryFullName}</td>
                  <td className="numeric">{formatDate(pullRequest.mergedAt)}</td>
                  <td
                    className={`numeric${pullRequest.cycleTimeSeconds === null ? ' absent' : ''}`}
                  >
                    {formatDuration(pullRequest.cycleTimeSeconds)}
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
