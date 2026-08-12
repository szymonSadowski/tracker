import Link from 'next/link';
import { db } from '@/db/client';
import { workspaceScope } from '@/db/scope';
import { loadWorkspacePage } from '@/ui/page-access';
import {
  listPullRequests,
  parseBucketWindow,
  periodOfDays,
  type MetricScope,
  type PullRequestListItem,
} from '@/analysis/aggregate';
import { listTeams, listRoster } from '@/teams/store';
import { insightState } from '@/insights/store';
import { COMPLEXITY_BANDS } from '@/insights/model';
import { syncStatus } from '@/repositories/store';
import { CoverageNotice, PeriodSelector } from '@/ui/components';
import { SyncRepositoryButton } from './sync-repository';
import { requestInsightAction } from './actions';
import { overrideComplexityAction } from '../settings/actions';
import {
  formatDate,
  formatDuration,
  PERIOD_OPTIONS,
  UNAVAILABLE,
} from '@/ui/format';
import { parsePeriodDays } from '@/ui/view-state';
import { complexityDisplay } from '@/surfaces/pull-request-row';

/**
 * One row's complexity (design D9, D12, spec: analytics-dashboard).
 *
 * A native `<details>`, so the expansion ships no client JavaScript, makes no request, and
 * certainly triggers no model call — the page is a server component and stays one (design D1,
 * D10). Everything shown here is a stored value.
 *
 * `canRequest` says insights are permitted for this workspace and the provider is configured. It
 * is what decides whether an `AI Analyze` control appears at all: with insights off there is no
 * control, and nothing this page renders can enqueue anything on its own.
 */
function ComplexityCell({
  pullRequest,
  canRequest,
  workspaceId,
  isOwner,
}: {
  pullRequest: PullRequestListItem;
  canRequest: boolean;
  workspaceId: string;
  isOwner: boolean;
}) {
  // Which of the three states this row is in, decided in `surfaces/pull-request-row` rather than
  // in a ternary here. Rendering reads the answer; it does not make it.
  const display = complexityDisplay(pullRequest, { canRequest });

  // Clicking this enqueues a job and returns — it never waits on a model (design D1, D12). On a row
  // that already has an insight it asks for a second look, and the existing one stays on screen
  // until the new result replaces it, so the label says which of the two it is.
  const analyze = display.canAnalyze ? (
    <form className="analyze" action={requestInsightAction.bind(null, workspaceId)}>
      <input type="hidden" name="pullRequestId" value={pullRequest.id} />
      <button type="submit">
        {display.kind === 'insight' ? 'Re-analyze' : 'AI Analyze'}
      </button>
    </form>
  ) : null;
  const override = isOwner ? (
    // A plain form posting a score to a server action, which re-checks owner access itself. The
    // control being rendered is not the authorization (design D10).
    <form
      className="complexity-override"
      action={overrideComplexityAction.bind(null, workspaceId)}
    >
      <input type="hidden" name="pullRequestId" value={pullRequest.id} />
      <label>
        Set complexity
        <select name="score" defaultValue={String(pullRequest.complexityScore ?? 3)}>
          {[1, 2, 3, 4, 5].map((score) => (
            <option key={score} value={score}>
              {score}
            </option>
          ))}
        </select>
      </label>
      <button type="submit">Save</button>
    </form>
  ) : null;

  /**
   * *Pending* and *unavailable* are different claims: one says an insight is coming, the other says
   * none is (spec: "An entry is awaiting its insight").
   *
   * A request that has not reached a worker yet says *Queued* rather than *Pending* — it is the
   * acknowledgement of the click, and it appears on the very next render because the queued job is
   * what the row is read against. Saying *Pending* for it would claim a model has the change when
   * the queue has only the request; the wait between the two is minutes, not milliseconds.
   */
  if (display.kind === 'pending') {
    return (
      <span className="muted">{display.stage === 'requested' ? 'Queued' : 'Pending'}</span>
    );
  }

  if (display.kind === 'absent') {
    /**
     * Nobody has asked. The control *is* the state — an `AI Analyze` button says "no insight, and
     * you can have one" more directly than the words "Not available" sitting next to it, and the
     * two together wrapped the cell onto two cramped lines for no added meaning.
     *
     * The expandable disclosure survives only where it carries something: a reason the last attempt
     * failed, or an owner's manual override. With nothing to expand and no control to offer, the
     * cell is the plain unavailable text.
     */
    const detail = display.failureReason ? (
      <details className="complexity">
        <summary>{UNAVAILABLE}</summary>
        <div className="complexity-detail">
          <p className="muted">No insight is available for this pull request: {display.failureReason}</p>
          {override}
        </div>
      </details>
    ) : null;

    if (analyze) {
      return (
        <div className="complexity-absent">
          {analyze}
          {detail}
        </div>
      );
    }
    return (
      detail ?? (
        <div className="complexity-absent">
          <span className="muted">{UNAVAILABLE}</span>
          {override}
        </div>
      )
    );
  }

  return (
    <details className="complexity">
      <summary>
        <span className={`chip band-${display.band}`}>{display.band}</span>{' '}
        <span className="complexity-line">{display.description}</span>
      </summary>
      <div className="complexity-detail">
        <p>{display.description}</p>
        <p className="muted">
          Complexity {display.score} of 5
          {display.correctedByOwner ? ' — set by a workspace owner' : ''}
        </p>
        {display.rationale ? <p className="muted">{display.rationale}</p> : null}
        {display.truncated ? (
          <p className="muted">
            Formed from part of the change: some files or content were omitted by size limits or
            excluded paths.
          </p>
        ) : null}
        {/* Said here rather than in the summary: what the row shows is still the current answer,
            and the fact that a newer one is being computed is detail, not a change of state. */}
        {display.reanalyzing ? (
          <p className="muted">Being analyzed again. This is the previous result until it lands.</p>
        ) : null}
        <p className="muted">A generated summary of the change, not review feedback.</p>
        {analyze}
        {override}
      </div>
    </details>
  );
}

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
  }>;
}) {
  const { workspaceId } = await params;
  const query = await searchParams;
  const { access } = await loadWorkspacePage(workspaceId);
  const scope = workspaceScope(db(), workspaceId);

  const days = parsePeriodDays(query.period);
  /**
   * A drill-through from a chart carries the bucket's own boundaries. They narrow the period
   * rather than replacing it, so the list is exactly the set the bucket was computed from
   * (spec: analytics-dashboard "A viewer drills into a phase").
   */
  const bucket = parseBucketWindow(query.from, query.to);
  const period = bucket ?? periodOfDays(days);

  // A repository filter can only narrow what the viewer may already see.
  const repositoryIds = query.repository
    ? access.visibleRepositoryIds.filter((id) => id === query.repository)
    : access.visibleRepositoryIds;
  // Undefined unless exactly one visible repository is selected — which is when syncing just that
  // one is a meaningful thing to offer.
  const selectedRepository = access.visibleRepositories.find((r) => r.id === query.repository);

  const state = query.state === 'open' || query.state === 'closed' ? query.state : 'merged';
  const filter: MetricScope = {
    period,
    repositoryIds,
    teamId: query.team ?? null,
    contributorId: query.author,
  };
  const complexity = COMPLEXITY_BANDS.includes(query.complexity as never)
    ? query.complexity
    : undefined;
  // None of these depends on another, so they go together rather than one after another
  // (design.md D2). `insightState` is a read of stored counts and configuration — opening this
  // page never triggers generation (spec: ai-provider "All AI work is asynchronous").
  const [status, teams, roster, pullRequests, insights] = await Promise.all([
    syncStatus(db(), workspaceId),
    listTeams(scope),
    listRoster(scope),
    listPullRequests(scope, filter, {
      merged: state === 'merged',
      state,
      workType: query.workType,
      complexity,
    }),
    insightState(db(), workspaceId),
  ]);

  /**
   * The three states a row's complexity can be in are not the same thing and are not shown the
   * same way: *pending* means a run has been dispatched for it, *unavailable* means nobody has
   * asked, and a band means there is an insight. Which of the three a row is in comes from that
   * row, not from the workspace — the workspace only decides whether asking is possible at all.
   */
  const insightsRunning = insights.availability === 'running';

  const link = (overrides: Record<string, string | undefined>) => {
    const next = new URLSearchParams({
      period: String(days),
      ...(query.team ? { team: query.team } : {}),
      ...(query.repository ? { repository: query.repository } : {}),
      ...(query.author ? { author: query.author } : {}),
      ...(state !== 'merged' ? { state } : {}),
      ...(complexity ? { complexity } : {}),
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
      <p className="muted">
        {pullRequests.length} pull request{pullRequests.length === 1 ? '' : 's'}
        {query.team ? ` for ${teams.find((team) => team.id === query.team)?.name ?? 'team'}` : ''}
        {query.workType ? ` classified as ${query.workType.replace('_', ' ')}` : ''}
        {complexity ? ` of ${complexity} complexity` : ''}{' '}
        {bucket ? `in ${bucket.label}` : `in the last ${days} days`}
      </p>

      {/* Through `link`, so choosing a period keeps the team, repository, author, state and
          complexity filters rather than clearing them. */}
      <PeriodSelector
        days={days}
        options={PERIOD_OPTIONS}
        hrefFor={(option) => link({ period: String(option) })}
      />
      <CoverageNotice
        periodStart={period.start}
        coverageStart={status.coverageStart}
        historySyncing={status.historySyncing}
        historySyncHref={access.role === 'owner' ? `/w/${workspaceId}/settings` : undefined}
      />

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

      {insightsRunning ? null : (
        <p className="notice">
          {insights.availability === 'unconfigured'
            ? 'Complexity is unavailable: this deployment has no model provider configured. Every other column and filter is unaffected.'
            : insights.availability === 'misconfigured'
              ? 'Complexity is unavailable: the model provider is configured incorrectly. Every other column and filter is unaffected.'
              : insights.availability === 'off'
                ? 'Complexity is unavailable: insights are turned off for this workspace. A workspace owner can turn them on in settings.'
                : /*
                     Not "the provider is not responding", which nothing here checked, and not
                     "insights will resume on a later run", which stopped being true when the sweep
                     was removed: nothing is coming for a pull request nobody has asked about
                     (design D12). What this state actually is: every attempt so far has failed, the
                     reason is stored on each row that failed, and the way forward is to ask again.
                   */
                  'Complexity is unavailable: every analysis attempted so far has failed. Each pull request that failed carries its reason; the analyze control asks again.'}
        </p>
      )}

      {pullRequests.length === 0 ? (
        <p className="notice">No pull requests match these filters in this period.</p>
      ) : (
        <table>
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
                <td>{pullRequest.authorLogin ?? UNAVAILABLE}</td>
                <td className="numeric">
                  {formatDate(state === 'merged' ? pullRequest.mergedAt : pullRequest.openedAt)}
                </td>
                <td className={`numeric${pullRequest.cycleTimeSeconds === null ? ' absent' : ''}`}>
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
                    pullRequest={pullRequest}
                    canRequest={insights.canRequest}
                    workspaceId={workspaceId}
                    isOwner={access.role === 'owner'}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </main>
  );
}
