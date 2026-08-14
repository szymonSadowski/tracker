/**
 * Aggregate queries over the derived layer (spec: analytics-dashboard, pr-metrics).
 *
 * Two rules shape everything here:
 *
 * 1. Absent values are excluded from aggregates and the aggregate reports its own coverage, so a
 *    median over 4 of 30 pull requests can never be read as a median over 30 (design.md D6).
 * 2. There is no function that orders contributors by a throughput or latency metric, and none
 *    that reports a latency, size, or churn metric per person on a team-scoped surface. That is
 *    the enforcement of design.md D10 — a ranking cannot be built from this module. The single
 *    per-person comparison the product offers is `contributorThroughputSeries` in `series.ts`:
 *    merged counts only, in name order (D10 as amended by `add-per-author-throughput`).
 */
import { observedStatus, reclaimBefore, unclaimedClause } from '../db/claim-window';
import { outstandingRequestClause } from '../jobs/requests';
import type { WorkspaceScope } from '../db/scope';
import type { SizeBucket } from './metrics';
import type { Granularity } from './series';

export interface Period {
  start: Date;
  end: Date;
  label: string;
}

export function periodOfDays(days: number, now: Date = new Date()): Period {
  return {
    start: new Date(now.getTime() - days * 24 * 3600_000),
    end: now,
    label: `Last ${days} days`,
  };
}

/**
 * The range an all-time selection resolves to: from the earliest activity the viewer's scope
 * actually holds, to now. `null` when the scope holds nothing at all, so the surface can present
 * its cold start rather than an empty range (spec: "All time in a workspace with no coverage at
 * all").
 *
 * Derived from the analysis rows rather than from `repositories.history_covered_from`, which is a
 * different question and answers it differently: a repository walked to its first pull request
 * records `history_complete` with no `covered_from` and so bounds nothing, and
 * `syncStatus().coverageStart` is deliberately the *latest* fully-covered point rather than the
 * earliest data held. The `MIN` over analysis rows is exact by construction, and never claims a
 * range the surfaces cannot draw (design D2).
 *
 * Re-read per request, so a history sync that extends coverage moves the range on the next reload.
 */
export async function allTimePeriod(
  scope: WorkspaceScope,
  options: { repositoryIds: readonly string[]; now?: Date },
): Promise<Period | null> {
  if (options.repositoryIds.length === 0) return null;
  const { rows } = await scope.query<{ start: Date | null }>(
    `SELECT MIN(COALESCE(a.merged_at, a.opened_at)) AS start
       FROM pr_analysis a
      WHERE a.workspace_id = :workspace
        AND a.repository_id = ANY($1::uuid[])`,
    [[...options.repositoryIds]],
  );
  const start = rows[0]?.start ?? null;
  if (start === null) return null;
  return { start, end: options.now ?? new Date(), label: 'All time' };
}

/**
 * The same period with its start moved back to the granularity's bucket boundary, so a series does
 * not open on a partial bucket that reads as a dip (design D2). Flooring only ever widens the
 * range, so it can include rows but never drop them — at all time there are none to include, and
 * what it buys is a first bucket aligned with every other one.
 */
export function floorToBucket(period: Period, granularity: Granularity): Period {
  const from = period.start;
  const start =
    granularity === 'month'
      ? new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1))
      : new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  if (granularity === 'week') {
    // Monday, as `date_trunc('week', …)` reads it.
    start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
  }
  return { ...period, start };
}

/**
 * A chart bucket's own window, as carried in a drill-through link. Returns undefined for anything
 * malformed, so a hand-edited URL falls back to the selected period rather than erroring.
 */
export function parseBucketWindow(
  from: string | undefined,
  to: string | undefined,
): Period | undefined {
  if (!from || !to) return undefined;
  const start = new Date(from);
  const end = new Date(to);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
    return undefined;
  }
  return {
    start,
    end,
    label: `${start.toISOString().slice(0, 10)} to ${end.toISOString().slice(0, 10)}`,
  };
}

/** The period immediately before `period`, for a trend against one's own previous period. */
export function previousPeriod(period: Period): Period {
  const span = period.end.getTime() - period.start.getTime();
  return {
    start: new Date(period.start.getTime() - span),
    end: period.start,
    label: `Previous ${Math.round(span / (24 * 3600_000))} days`,
  };
}

export interface MetricScope {
  period: Period;
  /** Repositories the viewer may see — access control is applied before aggregation (D8). */
  repositoryIds: readonly string[];
  teamId?: string | null;
  /** Contributors with no team assignment. Mutually exclusive with teamId. */
  unassignedOnly?: boolean;
  contributorId?: string;
  includeBots?: boolean;
}

export interface MetricSummary {
  /** Seconds. Null when no pull request in scope had a computable value. */
  median: number | null;
  p75: number | null;
  /** How many pull requests contributed a value, out of how many were in scope. */
  covered: number;
  total: number;
}

export interface TeamMetrics {
  mergedCount: number;
  openedCount: number;
  cycleTime: MetricSummary;
  timeToFirstReview: MetricSummary;
  timeToApproval: MetricSummary;
  sizeDistribution: Record<SizeBucket, number>;
  medianReviewCycles: number | null;
  contributors: number;
}

export interface Predicate {
  sql: string;
  params: unknown[];
}

/**
 * One predicate builder shared by the aggregates and by the drill-through list, so the list can
 * be exactly the set the aggregate was computed from (spec: analytics-dashboard).
 */
export function buildPredicate(scope: MetricScope, options: { merged: boolean }): Predicate {
  const params: unknown[] = [];
  const clauses = ['a.workspace_id = :workspace'];

  const push = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  if (scope.repositoryIds.length === 0) {
    // No visible repository: an empty set, expressed so the query still runs.
    clauses.push('false');
  } else {
    clauses.push(`a.repository_id = ANY(${push([...scope.repositoryIds])}::uuid[])`);
  }

  if (options.merged) {
    clauses.push('a.merged_at IS NOT NULL');
    clauses.push(`a.merged_at >= ${push(scope.period.start)}`);
    clauses.push(`a.merged_at < ${push(scope.period.end)}`);
  } else {
    clauses.push(`a.opened_at >= ${push(scope.period.start)}`);
    clauses.push(`a.opened_at < ${push(scope.period.end)}`);
  }

  if (!scope.includeBots) clauses.push('a.author_is_bot = false');

  if (scope.contributorId) {
    clauses.push(`a.author_contributor_id = ${push(scope.contributorId)}`);
  }

  if (scope.teamId) {
    /**
     * Attribution follows the membership interval the pull request falls in, so someone who moved
     * teams mid-period takes their earlier work with them rather than backdating all of it to
     * where they ended up (spec: "attributed to the team they belonged to on the merge date").
     *
     * The earliest interval is treated as reaching back indefinitely: a first assignment says who
     * someone is, and would otherwise silently drop every pull request they merged before an
     * owner got round to filling in the roster.
     */
    clauses.push(
      `EXISTS (SELECT 1 FROM team_memberships tm
                WHERE tm.workspace_id = a.workspace_id
                  AND tm.contributor_id = a.author_contributor_id
                  AND tm.team_id = ${push(scope.teamId)}
                  AND (COALESCE(a.merged_at, a.opened_at) >= tm.started_at
                       OR NOT EXISTS (SELECT 1 FROM team_memberships earlier
                                       WHERE earlier.workspace_id = tm.workspace_id
                                         AND earlier.contributor_id = tm.contributor_id
                                         AND earlier.started_at < tm.started_at))
                  AND (tm.ended_at IS NULL
                       OR COALESCE(a.merged_at, a.opened_at) < tm.ended_at))`,
    );
  } else if (scope.unassignedOnly) {
    clauses.push(
      `NOT EXISTS (SELECT 1 FROM team_members tm
                    WHERE tm.workspace_id = a.workspace_id
                      AND tm.contributor_id = a.author_contributor_id)`,
    );
  }

  return { sql: clauses.join('\n           AND '), params };
}

function summary(row: {
  median: number | null;
  p75: number | null;
  covered: number;
  total: number;
}): MetricSummary {
  return {
    median: row.median === null ? null : Math.round(row.median),
    p75: row.p75 === null ? null : Math.round(row.p75),
    covered: row.covered,
    total: row.total,
  };
}

export async function teamMetrics(
  scope: WorkspaceScope,
  filter: MetricScope,
): Promise<TeamMetrics> {
  const merged = buildPredicate(filter, { merged: true });
  const opened = buildPredicate(filter, { merged: false });

  const { rows } = await scope.query<{
    merged_count: number;
    contributors: number;
    cycle_median: number | null;
    cycle_p75: number | null;
    cycle_covered: number;
    review_median: number | null;
    review_p75: number | null;
    review_covered: number;
    approval_median: number | null;
    approval_p75: number | null;
    approval_covered: number;
    review_cycles_median: number | null;
    xs: number;
    s: number;
    m: number;
    l: number;
    xl: number;
  }>(
    `SELECT count(*)::int AS merged_count,
            count(DISTINCT a.author_contributor_id)::int AS contributors,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY a.cycle_time_seconds) AS cycle_median,
            percentile_cont(0.75) WITHIN GROUP (ORDER BY a.cycle_time_seconds) AS cycle_p75,
            count(a.cycle_time_seconds)::int AS cycle_covered,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY a.time_to_first_review_seconds) AS review_median,
            percentile_cont(0.75) WITHIN GROUP (ORDER BY a.time_to_first_review_seconds) AS review_p75,
            count(a.time_to_first_review_seconds)::int AS review_covered,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY a.time_to_approval_seconds) AS approval_median,
            percentile_cont(0.75) WITHIN GROUP (ORDER BY a.time_to_approval_seconds) AS approval_p75,
            count(a.time_to_approval_seconds)::int AS approval_covered,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY a.review_cycles) AS review_cycles_median,
            count(*) FILTER (WHERE a.size_bucket = 'xs')::int AS xs,
            count(*) FILTER (WHERE a.size_bucket = 's')::int AS s,
            count(*) FILTER (WHERE a.size_bucket = 'm')::int AS m,
            count(*) FILTER (WHERE a.size_bucket = 'l')::int AS l,
            count(*) FILTER (WHERE a.size_bucket = 'xl')::int AS xl
       FROM pr_analysis a
      WHERE ${merged.sql}`,
    merged.params,
  );

  const openedRow = await scope.query<{ opened_count: number }>(
    `SELECT count(*)::int AS opened_count FROM pr_analysis a WHERE ${opened.sql}`,
    opened.params,
  );

  const row = rows[0]!;
  const total = row.merged_count;

  return {
    mergedCount: row.merged_count,
    openedCount: openedRow.rows[0]!.opened_count,
    contributors: row.contributors,
    cycleTime: summary({
      median: row.cycle_median,
      p75: row.cycle_p75,
      covered: row.cycle_covered,
      total,
    }),
    timeToFirstReview: summary({
      median: row.review_median,
      p75: row.review_p75,
      covered: row.review_covered,
      total,
    }),
    timeToApproval: summary({
      median: row.approval_median,
      p75: row.approval_p75,
      covered: row.approval_covered,
      total,
    }),
    medianReviewCycles:
      row.review_cycles_median === null ? null : Number(row.review_cycles_median.toFixed(1)),
    sizeDistribution: { xs: row.xs, s: row.s, m: row.m, l: row.l, xl: row.xl },
  };
}

export interface PullRequestListItem {
  id: string;
  number: number;
  title: string;
  url: string | null;
  state: string;
  repositoryFullName: string;
  authorLogin: string | null;
  authorContributorId: string | null;
  mergedAt: Date | null;
  openedAt: Date;
  cycleTimeSeconds: number | null;
  timeToFirstReviewSeconds: number | null;
  additions: number | null;
  deletions: number | null;
  filesChanged: number | null;
  sizeBucket: SizeBucket | null;
  /**
   * The insight, when there is one. Every field is null for a pull request without one, and the
   * row is otherwise unaffected — the join is a LEFT JOIN and every surface reading it tolerates
   * an empty one (design D5).
   */
  complexityScore: number | null;
  complexityBand: string | null;
  description: string | null;
  scoreRationale: string | null;
  diffTruncated: boolean;
  complexityCorrected: boolean;
  insightFailureReason: string | null;
  /**
   * `pending` when a run has been dispatched and no result has landed yet. Null when nothing has
   * ever been asked for this pull request — which under a request-driven trigger is the ordinary
   * case, not a queue that is behind (design D12).
   *
   * A claim past the run TTL reads null rather than `pending`: it has been abandoned, and the next
   * request naming this pull request will pick it up. See `observedStatus` for why this is not the
   * stored value.
   */
  insightStatus: string | null;
  /**
   * A run is outstanding for this pull request. Independent of `insightStatus`: a row can hold an
   * insight and have a re-analysis of it in flight at the same time, which is what keeps the
   * existing answer on screen instead of blanking it while the new one is computed.
   */
  insightInFlight: boolean;
  /**
   * Somebody has asked and no run has been dispatched yet — a job naming this pull request is
   * queued or running (`src/jobs/requests.ts`).
   *
   * Read separately from `insightInFlight` because the two are different reports: one says a model
   * has the change, the other says the queue has the request. Both mean *do not offer to ask again*.
   */
  insightRequested: boolean;
}

export const DEFAULT_PAGE_SIZE = 50;

/**
 * The filters the list applies on top of the shared predicate. One shape, so `listPullRequests` and
 * `countPullRequests` cannot end up filtering differently — a total that disagreed with the rows
 * would be worse than no total (design D5).
 */
export interface PullRequestFilters {
  merged?: boolean;
  state?: 'open' | 'closed' | 'merged';
  /** Narrows to one classified work type, for a work-mix segment drill-through. */
  workType?: string;
  /**
   * Narrows to one complexity band, for a distribution segment drill-through. Pull requests
   * without an insight are *excluded* rather than treated as low: absence is not a value
   * (spec: analytics-dashboard "A viewer filters by complexity").
   */
  complexity?: string;
}

/** The list's filters as SQL, appended to `buildPredicate`'s output. */
function listClauses(filters: PullRequestFilters, params: unknown[]): string {
  let extra = '';
  if (filters.state) {
    params.push(filters.state);
    extra += ` AND a.pr_state = $${params.length}`;
  }
  if (filters.workType) {
    params.push(filters.workType);
    extra += ` AND EXISTS (SELECT 1 FROM pr_classifications k
                            WHERE k.workspace_id = a.workspace_id
                              AND k.pull_request_id = a.pull_request_id
                              AND k.status = 'classified'
                              AND k.work_type = $${params.length})`;
  }
  if (filters.complexity) {
    params.push(filters.complexity);
    extra += ` AND EXISTS (SELECT 1 FROM pr_insights i
                            WHERE i.workspace_id = a.workspace_id
                              AND i.pull_request_id = a.pull_request_id
                              AND i.status = 'insighted'
                              AND i.complexity_band = $${params.length})`;
  }
  return extra;
}

/**
 * How many pull requests match — the total the list pages through, run through the same predicate
 * and the same list filters as the rows themselves (design D5).
 */
export async function countPullRequests(
  scope: WorkspaceScope,
  filter: MetricScope,
  filters: PullRequestFilters = {},
): Promise<number> {
  const predicate = buildPredicate(filter, { merged: filters.merged ?? true });
  const params = [...predicate.params];
  const extra = listClauses(filters, params);
  const { rows } = await scope.query<{ total: number }>(
    `SELECT count(*)::int AS total FROM pr_analysis a WHERE ${predicate.sql}${extra}`,
    params,
  );
  return rows[0]?.total ?? 0;
}

/**
 * The pull requests behind a metric. Called with the same `MetricScope` the aggregate used, it
 * returns exactly that input set.
 *
 * Paged rather than capped: the old 200-row ceiling was invisible, and over a long range it
 * silently dropped matching pull requests (spec: "A page SHALL NOT silently omit matching pull
 * requests").
 */
export async function listPullRequests(
  scope: WorkspaceScope,
  filter: MetricScope,
  options: PullRequestFilters & {
    /** 1-based. A page past the end is empty rather than an error (spec). */
    page?: number;
    pageSize?: number;
    /** Injectable so a test can age a claim past its TTL without waiting a day. */
    now?: Date;
  } = {},
): Promise<PullRequestListItem[]> {
  const predicate = buildPredicate(filter, { merged: options.merged ?? true });
  const params = [...predicate.params];
  const extra = listClauses(options, params);
  // Two horizons, one per dispatch kind, chosen per row by the kind stored on the claim (design
  // D14). A synchronous run cannot outlive the pass that dispatched it, so its claim expires in an
  // hour; a batch's keeps the day it may legitimately need.
  const horizons = reclaimBefore(options.now);
  params.push(horizons.sync);
  const syncTtlParam = `$${params.length}`;
  params.push(horizons.batch);
  const claimTtlParam = { sync: syncTtlParam, batch: `$${params.length}` };
  const pageSize = Math.max(1, options.pageSize ?? DEFAULT_PAGE_SIZE);
  params.push(pageSize);
  const limitParam = `$${params.length}`;
  params.push((Math.max(1, options.page ?? 1) - 1) * pageSize);
  const offsetParam = `$${params.length}`;

  const { rows } = await scope.query<{
    id: string;
    number: number;
    title: string;
    url: string | null;
    state: string;
    repository_full_name: string;
    author_login: string | null;
    author_contributor_id: string | null;
    merged_at: Date | null;
    opened_at: Date;
    cycle_time_seconds: number | null;
    time_to_first_review_seconds: number | null;
    additions: number | null;
    deletions: number | null;
    files_changed: number | null;
    size_bucket: SizeBucket | null;
    complexity_score: number | null;
    complexity_band: string | null;
    description: string | null;
    score_rationale: string | null;
    diff_truncated: boolean | null;
    complexity_corrected: boolean | null;
    insight_failure_reason: string | null;
    insight_status: string | null;
    insight_in_flight: boolean | null;
    insight_requested: boolean | null;
  }>(
    `SELECT pr.id, pr.number, pr.title, pr.url, pr.state,
            r.full_name AS repository_full_name,
            c.login AS author_login,
            a.author_contributor_id, a.merged_at, a.opened_at,
            a.cycle_time_seconds, a.time_to_first_review_seconds,
            a.additions, a.deletions, a.files_changed, a.size_bucket,
            i.complexity_score, i.complexity_band, i.description, i.score_rationale,
            i.diff_truncated, i.human_corrected AS complexity_corrected,
            i.failure_reason AS insight_failure_reason,
            ${observedStatus('i', claimTtlParam)} AS insight_status,
            NOT ${unclaimedClause('i', claimTtlParam)} AS insight_in_flight,
            ${outstandingRequestClause('a.workspace_id', 'a.pull_request_id')} AS insight_requested
       FROM pr_analysis a
       JOIN pull_requests pr ON pr.id = a.pull_request_id
       JOIN repositories r ON r.id = a.repository_id
       LEFT JOIN contributors c ON c.id = a.author_contributor_id
       LEFT JOIN pr_insights i
         ON i.workspace_id = a.workspace_id AND i.pull_request_id = a.pull_request_id
      WHERE ${predicate.sql}${extra}
      -- The pull request id breaks ties, so two rows sharing a timestamp cannot swap places
      -- between two pages and be listed twice or not at all (design D5).
      ORDER BY COALESCE(a.merged_at, a.opened_at) DESC, a.pull_request_id DESC
      LIMIT ${limitParam} OFFSET ${offsetParam}`,
    params,
  );

  return rows.map((row) => ({
    id: row.id,
    number: row.number,
    title: row.title,
    url: row.url,
    state: row.state,
    repositoryFullName: row.repository_full_name,
    authorLogin: row.author_login,
    authorContributorId: row.author_contributor_id,
    mergedAt: row.merged_at,
    openedAt: row.opened_at,
    cycleTimeSeconds: row.cycle_time_seconds,
    timeToFirstReviewSeconds: row.time_to_first_review_seconds,
    additions: row.additions,
    deletions: row.deletions,
    filesChanged: row.files_changed,
    sizeBucket: row.size_bucket,
    complexityScore: row.complexity_score,
    complexityBand: row.complexity_band,
    description: row.description,
    scoreRationale: row.score_rationale,
    diffTruncated: row.diff_truncated ?? false,
    complexityCorrected: row.complexity_corrected ?? false,
    insightFailureReason: row.insight_failure_reason,
    insightStatus: row.insight_status,
    insightInFlight: row.insight_in_flight ?? false,
    insightRequested: row.insight_requested ?? false,
  }));
}

/**
 * Activity by contributors with no team assignment, so a team view can say plainly that its
 * totals do not include it (spec: tenancy-and-teams).
 */
export async function unassignedActivity(
  scope: WorkspaceScope,
  filter: Omit<MetricScope, 'teamId' | 'unassignedOnly'>,
): Promise<{ mergedCount: number; contributors: number }> {
  const predicate = buildPredicate({ ...filter, unassignedOnly: true }, { merged: true });
  const { rows } = await scope.query<{ merged_count: number; contributors: number }>(
    `SELECT count(*)::int AS merged_count,
            count(DISTINCT a.author_contributor_id)::int AS contributors
       FROM pr_analysis a
      WHERE ${predicate.sql}`,
    predicate.params,
  );
  return { mergedCount: rows[0]!.merged_count, contributors: rows[0]!.contributors };
}
