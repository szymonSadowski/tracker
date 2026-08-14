import Link from 'next/link';
import { db } from '@/db/client';
import { workspaceScope } from '@/db/scope';
import { loadWorkspacePage } from '@/ui/page-access';
import {
  allTimePeriod,
  countPullRequests,
  DEFAULT_PAGE_SIZE,
  listPullRequests,
  parseBucketWindow,
  periodOfDays,
  type MetricScope,
  type PullRequestFilters,
} from '@/analysis/aggregate';
import { listTeams, listRoster } from '@/teams/store';
import { insightState } from '@/insights/store';
import { COMPLEXITY_BANDS } from '@/insights/model';
import { syncStatus } from '@/repositories/store';
import { ColdStart, CoverageNotice, HistoryDepthNotice, PeriodSelector } from '@/ui/components';
import { SyncRepositoryButton } from './sync-repository';
import { requestInsightAction } from './actions';
import { overrideComplexityAction } from '../settings/actions';
import { formatDate, formatDuration, periodLabel, UNAVAILABLE } from '@/ui/format';
import { parsePeriodSelection, periodParam } from '@/ui/view-state';
import { complexityDisplay } from '@/surfaces/pull-request-row';
import { availabilityDescription } from '@/surfaces/ai-availability';
/**
 * The two insight cells, outside this module so a test can render them (design D15). What decides
 * whether a control appears is `complexityDisplay`; what a control is allowed to do is re-checked
 * inside the action it posts to (design D10).
 */
import { ComplexityCell, InsightCell } from '@/ui/insight-cells';

/**
 * The pull requests behind the metrics, filterable by repository, author, team, and state. Opened
 * from a team metric, it contains exactly the set that metric was computed from.
 */
export default async function PullRequestsPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<{
    period?: string;
    team?: string;
    repository?: string;
    author?: string;
    state?: string;
    /** A chart bucket's own window, so a point on a chart opens exactly its pull requests. */
    from?: string;
    to?: string;
    workType?: string;
    /** A complexity band, from the distribution chart or the filter row. */
    complexity?: string;
    /** 1-based page through the matching set. */
    page?: string;
  }>;
}) {
  const { workspaceId } = await params;
  const query = await searchParams;
  const { access } = await loadWorkspacePage(workspaceId);
  const scope = workspaceScope(db(), workspaceId);

  const selection = parsePeriodSelection(query.period);
  /**
   * A drill-through from a chart carries the bucket's own boundaries. They narrow the period
   * rather than replacing it, so the list is exactly the set the bucket was computed from
   * (spec: analytics-dashboard "A viewer drills into a phase").
   */
  const bucket = parseBucketWindow(query.from, query.to);
  // A page past the end is empty rather than an error (spec: "A page beyond the last one").
  const requestedPage = Math.max(1, Number.parseInt(query.page ?? '', 10) || 1);

  // A repository filter can only narrow what the viewer may already see.
  const repositoryIds = query.repository
    ? access.visibleRepositoryIds.filter((id) => id === query.repository)
    : access.visibleRepositoryIds;
  // Undefined unless exactly one visible repository is selected — which is when syncing just that
  // one is a meaningful thing to offer.
  const selectedRepository = access.visibleRepositories.find((r) => r.id === query.repository);

  const state = query.state === 'open' || query.state === 'closed' ? query.state : 'merged';
  const complexity = COMPLEXITY_BANDS.includes(query.complexity as never)
    ? query.complexity
    : undefined;
  // None of these depends on another, so they go together rather than one after another
  // (design.md D2), resolving all time among them rather than before them (design D4).
  // `insightState` is a read of stored counts and configuration — opening this page never triggers
  // generation (spec: ai-provider "All AI work is asynchronous").
  const [status, teams, roster, insights, resolved] = await Promise.all([
    syncStatus(db(), workspaceId),
    listTeams(scope),
    listRoster(scope),
    insightState(db(), workspaceId),
    bucket
      ? Promise.resolve(bucket)
      : selection.kind === 'all'
        ? allTimePeriod(scope, { repositoryIds })
        : Promise.resolve(periodOfDays(selection.days)),
  ]);

  /**
   * All time over a scope that holds nothing at all: a cold start rather than an empty range
   * presented as a period in which nothing happened (spec: "All time in a workspace with no
   * coverage at all").
   */
  if (resolved === null) {
    return (
      <main>
        <h1>Pull requests</h1>
        <ColdStart title="No pull request history yet">
          All time covers the history this workspace holds, and nothing has been ingested yet for
          the repositories visible to you.
        </ColdStart>
      </main>
    );
  }

  const period = resolved;
  const filter: MetricScope = {
    period,
    repositoryIds,
    teamId: query.team ?? null,
    contributorId: query.author,
  };
  // One shape for both queries, so the total can never disagree with the rows (design D5).
  const filters: PullRequestFilters = {
    merged: state === 'merged',
    state,
    workType: query.workType,
    complexity,
  };
  const [pullRequests, total] = await Promise.all([
    listPullRequests(scope, filter, { ...filters, page: requestedPage }),
    countPullRequests(scope, filter, filters),
  ]);
  const pageCount = Math.max(1, Math.ceil(total / DEFAULT_PAGE_SIZE));
  const firstShown = (requestedPage - 1) * DEFAULT_PAGE_SIZE + 1;

  /**
   * The three states a row's complexity can be in are not the same thing and are not shown the
   * same way: *pending* means a run has been dispatched for it, *unavailable* means nobody has
   * asked, and a band means there is an insight. Which of the three a row is in comes from that
   * row, not from the workspace — the workspace only decides whether asking is possible at all.
   */
  const insightsRunning = insights.availability === 'running';

  /**
   * Every link on this page, so a filter, a period, or a page can be changed without dropping the
   * rest (spec: "the next page is drawn from the same filtered set with every filter still
   * applied"). Changing a filter returns to the first page: what page 7 held under the old filter
   * is not a question with an answer.
   */
  const link = (overrides: Record<string, string | undefined>) => {
    const next = new URLSearchParams({
      period: periodParam(selection),
      ...(query.team ? { team: query.team } : {}),
      ...(query.repository ? { repository: query.repository } : {}),
      ...(query.author ? { author: query.author } : {}),
      ...(state !== 'merged' ? { state } : {}),
      ...(complexity ? { complexity } : {}),
      ...(query.workType ? { workType: query.workType } : {}),
      ...(bucket && query.from && query.to ? { from: query.from, to: query.to } : {}),
    });
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) next.delete(key);
      else next.set(key, value);
    }
    return `/w/${workspaceId}/pulls?${next.toString()}`;
  };

  return (
    <main>
      <h1>Pull requests</h1>
      {/*
        The total matching the filters, not how many rows this page happens to hold — the count
        that used to be here was `pullRequests.length`, which read as the number of matches while
        silently meaning "up to 200" (spec: "states how many pull requests match").
      */}
      <p className="muted">
        {total} pull request{total === 1 ? '' : 's'}
        {query.team ? ` for ${teams.find((team) => team.id === query.team)?.name ?? 'team'}` : ''}
        {query.workType ? ` classified as ${query.workType.replace('_', ' ')}` : ''}
        {complexity ? ` of ${complexity} complexity` : ''}{' '}
        {bucket
          ? `in ${bucket.label}`
          : selection.kind === 'all'
            ? `over all time, from ${formatDate(period.start)}`
            : `in the last ${selection.days} days`}
        {total > pullRequests.length && pullRequests.length > 0
          ? ` · showing ${firstShown}–${firstShown + pullRequests.length - 1}`
          : ''}
      </p>

      {/* Through `link`, so choosing a period keeps the team, repository, author, state and
          complexity filters rather than clearing them. A period change starts again at page one. */}
      <PeriodSelector
        selection={selection}
        label={periodLabel(selection, period)}
        hrefFor={(option) => link({ period: periodParam(option), page: undefined })}
      />
      <CoverageNotice
        periodStart={period.start}
        coverageStart={status.coverageStart}
        historySyncing={status.historySyncing}
        historySyncHref={access.role === 'owner' ? `/w/${workspaceId}/settings` : undefined}
      />
      {selection.kind === 'all' && !bucket ? (
        <HistoryDepthNotice
          coverage={status.coverage}
          repositoryIds={repositoryIds}
          historySyncing={status.historySyncing}
          historySyncHref={access.role === 'owner' ? `/w/${workspaceId}/settings` : undefined}
        />
      ) : null}

      <div className="period">
        <span className="muted">State:</span>
        {(['merged', 'open', 'closed'] as const).map((option) => (
          <Link
            key={option}
            className={option === state ? 'chip chip-active' : 'chip'}
            href={link({ state: option === 'merged' ? undefined : option })}
          >
            {option}
          </Link>
        ))}
      </div>

      <div className="period">
        <span className="muted">Repository:</span>
        <Link
          className={query.repository ? 'chip' : 'chip chip-active'}
          href={link({ repository: undefined })}
        >
          all
        </Link>
        {access.visibleRepositories.map((repository) => (
          <Link
            key={repository.id}
            className={query.repository === repository.id ? 'chip chip-active' : 'chip'}
            href={link({ repository: repository.id })}
          >
            {repository.name}
          </Link>
        ))}
        {selectedRepository ? (
          <SyncRepositoryButton
            workspaceId={workspaceId}
            repositoryId={selectedRepository.id}
            repositoryName={selectedRepository.name}
          />
        ) : null}
      </div>

      <div className="period">
        <span className="muted">Team:</span>
        <Link className={query.team ? 'chip' : 'chip chip-active'} href={link({ team: undefined })}>
          all
        </Link>
        {teams.map((team) => (
          <Link
            key={team.id}
            className={query.team === team.id ? 'chip chip-active' : 'chip'}
            href={link({ team: team.id })}
          >
            {team.name}
          </Link>
        ))}
      </div>

      <div className="period">
        <span className="muted">Author:</span>
        <Link
          className={query.author ? 'chip' : 'chip chip-active'}
          href={link({ author: undefined })}
        >
          all
        </Link>
        {roster.map((entry) => (
          <Link
            key={entry.contributorId}
            className={query.author === entry.contributorId ? 'chip chip-active' : 'chip'}
            href={link({ author: entry.contributorId })}
          >
            {entry.login}
          </Link>
        ))}
      </div>

      <div className="period">
        <span className="muted">Complexity:</span>
        <Link
          className={complexity ? 'chip' : 'chip chip-active'}
          href={link({ complexity: undefined })}
        >
          all
        </Link>
        {COMPLEXITY_BANDS.map((band) => (
          <Link
            key={band}
            className={complexity === band ? 'chip chip-active' : 'chip'}
            href={link({ complexity: band })}
          >
            {band}
          </Link>
        ))}
      </div>

      {/*
        Which of the three reasons applies is the useful part: an owner can act on "not
        configured" and on "turned off", and can only wait on "unavailable" (spec:
        analytics-dashboard "Insights are unavailable for the workspace").
      */}
      {/*
        A request the spend bound refused says so, rather than leaving the row silently
        unanalyzed (spec: analytics-dashboard "The workspace spend bound is reached").
      */}
      {insights.canRequest && insights.pausedReason ? (
        <p className="notice">{insights.pausedReason}</p>
      ) : null}

      {/*
        One description per state, from `surfaces/ai-availability`, so this page, workspace
        settings, and the complexity chart cannot word the same union three different ways — which
        is how settings came to assert a provider fault while this page, corrected once already,
        said the truthful thing (design D13, spec: "The same state is described identically wherever
        it appears"). What is local to this surface is the consequence, not the state.
      */}
      {insightsRunning ? null : (
        <p className="notice">
          {availabilityDescription(insights.availability, 'insights')} Complexity and the insight
          description are unavailable; every other column and filter is unaffected.{' '}
          {insights.availability === 'off' && access.role === 'owner' ? (
            <Link href={`/w/${workspaceId}/settings`}>Turn insights on in settings</Link>
          ) : null}
        </p>
      )}

      {pullRequests.length === 0 ? (
        /*
         * A page past the end is a page with nothing on it, not a failure — and it says how to get
         * back to one that exists (spec: "A page beyond the last one is requested").
         */
        requestedPage > pageCount && total > 0 ? (
          <p className="notice">
            There is no page {requestedPage}; this set has {pageCount} page
            {pageCount === 1 ? '' : 's'}.{' '}
            <Link href={link({ page: undefined })}>Back to the first page</Link>
          </p>
        ) : (
          <p className="notice">No pull requests match these filters in this period.</p>
        )
      ) : (
        // Below the table's own minimum this box scrolls, so the page never does.
        <div className="table-scroll">
          <table className="pull-request-table">
            {/*
            Nine columns inside a 1080px shell, two of them prose. Discovered from their contents
            they do not fit: `td.numeric` is `nowrap`, so "Not available" claims its full width
            twice over, and the table then overflows the page rather than the cell. So the shares
            are declared here and `table-layout: fixed` holds them — the two prose columns take what
            is left over, and nothing a cell contains can push the page sideways.
          */}
            <colgroup>
              <col style={{ width: '16%' }} />
              <col style={{ width: '10%' }} />
              <col style={{ width: '10%' }} />
              <col style={{ width: '8%' }} />
              <col style={{ width: '7%' }} />
              <col style={{ width: '8%' }} />
              {/* Wide enough to hold `+3762/−1655` whole on a line of its own; see the numeric rule. */}
              <col style={{ width: '11%' }} />
              <col style={{ width: '11%' }} />
              <col style={{ width: '19%' }} />
            </colgroup>
            <thead>
              <tr>
                <th>Pull request</th>
                <th>Repository</th>
                <th>Author</th>
                <th>{state === 'merged' ? 'Merged' : 'Opened'}</th>
                <th>Cycle time</th>
                <th>To first review</th>
                <th>Size</th>
                <th className="complexity-column">Complexity</th>
                <th className="insights-column">Insights</th>
              </tr>
            </thead>
            <tbody>
              {pullRequests.map((pullRequest) => {
                // One state per row, read by both insight columns (design D15).
                const display = complexityDisplay(pullRequest, { canRequest: insights.canRequest });
                return (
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
                    <td>{pullRequest.authorLogin ?? UNAVAILABLE}</td>
                    <td className="numeric">
                      {formatDate(state === 'merged' ? pullRequest.mergedAt : pullRequest.openedAt)}
                    </td>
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
                      {formatDuration(pullRequest.timeToFirstReviewSeconds)}
                    </td>
                    <td className="numeric">
                      {pullRequest.sizeBucket?.toUpperCase() ?? UNAVAILABLE}{' '}
                      {pullRequest.additions !== null ? (
                        <span className="muted">
                          +{pullRequest.additions}/−{pullRequest.deletions ?? 0}
                        </span>
                      ) : null}
                    </td>
                    <td
                      className={`complexity-column${
                        pullRequest.complexityBand === null ? ' absent' : ''
                      }`}
                    >
                      <ComplexityCell
                        display={display}
                        pullRequestId={pullRequest.id}
                        analyzeAction={requestInsightAction.bind(null, workspaceId)}
                        overrideAction={
                          access.role === 'owner'
                            ? overrideComplexityAction.bind(null, workspaceId)
                            : undefined
                        }
                      />
                    </td>
                    <td className={`insights-column${display.kind === 'insight' ? '' : ' absent'}`}>
                      <InsightCell display={display} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/*
        Paging, through `link` like every other control here, so advancing a page carries the
        period, team, repository, author, state, work type and complexity with it (spec: "A viewer
        moves to the next page").
      */}
      {pageCount > 1 ? (
        <div className="period">
          <span className="muted">
            Page {Math.min(requestedPage, pageCount)} of {pageCount}
          </span>
          {requestedPage > 1 ? (
            <Link className="chip" href={link({ page: String(requestedPage - 1) })}>
              Previous
            </Link>
          ) : null}
          {requestedPage < pageCount ? (
            <Link className="chip" href={link({ page: String(requestedPage + 1) })}>
              Next
            </Link>
          ) : null}
        </div>
      ) : null}
    </main>
  );
}
