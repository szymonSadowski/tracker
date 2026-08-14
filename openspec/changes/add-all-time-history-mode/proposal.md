## Why

Every metric surface stops at 90 days. The period control offers 7, 30, and 90 days, and 90 is also
the default backfill window — so the longest question a viewer can ask is the shortest history the
product happens to hold. A repository's full history is already ingestible: `github-data-sync`
specifies a member-requested history sync over "all available history", the ingestion path exists,
and per-repository coverage is recorded. Nothing on the dashboard can look at what that sync brings
back. The result is that deepening coverage buys a viewer nothing they can see.

The questions that need the long view are exactly the ones the product is for: how complexity, work
mix, churn, and cycle time moved across a year or across the life of the repository, and what every
pull request in it was. Those are trend questions, and a 90-day ceiling answers none of them.

## What Changes

- **An "All time" period option**, alongside 7 / 30 / 90 days, on every metric surface that carries a
  period control: the team view, the personal view, a contributor's detail, and the pull request
  list. Selecting it is the whole of "history mode" — there is no separate page and no second
  navigation.
- **The period stops being a day count.** All time has no fixed length; it resolves at request time
  to the workspace's earliest recorded pull request coverage across the repositories the viewer can
  see, ending now. Period parsing, the view state that carries it through links, and the drill-
  through into the pull request list all learn a period that is a *choice* rather than a number.
- **Charts bucket by month at all time**, as the derived default, and the granularity control
  remains free to override it. Day granularity across several years is not a chart, so the derived
  default matters more here than at any other period.
- **Every chart already on the surfaces draws over the full range** — cycle time and its phases,
  throughput, churn composition, commit activity, distributions, work mix, and the complexity
  distribution and trend that `add-pr-insights` adds. No chart is excluded from all time, and no
  chart gains a special all-time variant.
- **The pull request list is paginated.** At 90 days a 200-row cap was a ceiling nobody reached; over
  a repository's life it silently truncates. The list gains explicit paging that preserves the
  period, team, repository, author, state, work type, and complexity filters, and states the total
  it is paging through. This is a behavior change at every period, not only at all time.
- **All time states its own coverage.** When the resolved range begins later than the repository's
  first pull request — coverage was never deepened — the surface says so and offers the history sync
  that would extend it, through the notice the surfaces already carry. Choosing all time never
  enqueues ingestion by itself: a page view does not start heavy background work.
- **A workspace with no recorded coverage** — nothing ingested yet — falls back to the existing cold
  start state rather than resolving to an empty or unbounded range.

Not in scope: changing the default backfill window, starting a history sync automatically, a custom
date-range picker, quarter or year bucket granularity, exporting the list, and any change to how a
metric is computed within a bucket.

## Capabilities

### New Capabilities

None. This extends the reach of surfaces that already exist rather than introducing a capability.

### Modified Capabilities

- `analytics-dashboard`: the period control gains an all-time option whose range is derived from
  recorded coverage rather than a day count; the pull request list becomes paginated and states the
  total it is paging through; the coverage notice covers the all-time case, including a workspace
  whose coverage was never deepened.

## Impact

- **UI / view state**: `src/ui/format.ts` (`PERIOD_OPTIONS`), `src/ui/view-state.ts`
  (`parsePeriodDays`, `parseGranularity`, `ChartView.href`, `ChartView.drillThrough`,
  `DEFAULT_PERIOD_DAYS`), `src/ui/components.tsx` (`PeriodSelector`, `CoverageNotice`).
- **Analysis**: `src/analysis/aggregate.ts` (`periodOfDays` and a coverage-derived period,
  `listPullRequests` paging and total count), `src/analysis/series.ts` (bucket count over long
  ranges).
- **Coverage**: `src/repositories/coverage.ts` / `coverageStart` becomes an input to period
  resolution, not only to the notice.
- **Pages**: `app/w/[workspaceId]/page.tsx`, `me/page.tsx`, `people/[contributorId]/page.tsx`,
  `pulls/page.tsx`.
- **Tests**: `tests/surfaces/view-state.test.ts` asserts today that a period of `365` falls back to
  30 — that assertion changes shape. `tests/analysis/series.ts` and `tests/surfaces/charts.test.ts`
  gain long-range cases.
- **Performance**: series and list queries run over the full retained history. Query shapes are
  unchanged; the ranges are wider, and index coverage for the widened scans needs checking.
- **No migration, no ingestion change, no new configuration.**
