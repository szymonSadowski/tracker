## Context

See proposal.md — Why. What matters for the approach is the shape of what exists:

- **A period is a number.** `PERIOD_OPTIONS = [7, 30, 90]` (`src/ui/format.ts:99`), `parsePeriodDays`
  clamps the URL to one of them, `ChartView.days` carries it, `periodOfDays(days)` turns it into a
  `Period { start, end, label }`, and `parseGranularity(value, days)` derives the bucket size from
  it. Every surface reads the number and every link writes it.
- **Coverage is already recorded and already read.** `syncStatus().coverageStart` is *the point from
  which the workspace is completely covered* — the **latest** of the in-scope repositories' coverage
  starts, deliberately, because a period is only fully covered when every repository covers it. It
  drives `CoverageNotice`. It is the wrong bound for resolving all time, which wants the **earliest**
  data held, not the latest fully-covered point. The two must not be conflated.
- **Full-history ingestion exists.** `src/ingest/history.ts` walks by `CREATED_AT` back to a
  requested date or to the repository's first pull request, records coverage as it goes, and is
  reachable from settings. Nothing on the read side asks for more than 90 days.
- **The list is capped, not paged.** `listPullRequests` takes `limit` (default 200), orders by
  `COALESCE(a.merged_at, a.opened_at) DESC`, and returns rows with no total and no cursor. The page
  renders `pullRequests.length` as though it were the count of matches.

Constraint that shapes everything below: period parsing is pure and synchronous (a URL string in,
a value out), while resolving all time requires reading the database. Those cannot be the same step.

## Goals / Non-Goals

**Goals:**

- One period type that can express "all time" without any surface doing arithmetic on a sentinel.
- All-time resolution derived from data actually held, re-derived per request, never cached into a URL.
- Pagination that is correct under every existing filter and does not change what a page contains
  when the underlying set is unchanged.
- No new table, no migration, no configuration, no ingestion trigger.

**Non-Goals:**

- Pre-aggregated or materialized long-range rollups. If all-time series turn out slow, the fix is an
  index or a bucket-level cache, decided with a measurement, not designed here.
- Keyset/cursor pagination for the list (see D5).
- Custom date ranges, quarter/year granularity, and any change to bucketing itself
  (`metric-aggregation` is already range-agnostic — a wider range is not a new requirement there).

## Decisions

### D1 — A period selection is a tagged union, resolved server-side

```ts
type PeriodSelection = { kind: 'days'; days: number } | { kind: 'all' };
```

`parsePeriodDays` becomes `parsePeriodSelection(value)`: `'all'` → `{ kind: 'all' }`, a member of
`PERIOD_OPTIONS` → `{ kind: 'days' }`, anything else → the 30-day default. `ChartView.days: number`
becomes `ChartView.period: PeriodSelection`, and `href` emits `period=all` for the all-time case and
omits the parameter only for the 30-day default as it does today. `drillThrough` — which today writes
`period: String(this.days)` unconditionally — writes `all` the same way, so a chart bucket
drill-through out of an all-time surface does not silently land on 30 days.

Resolution to a concrete `Period` happens in the server component, which is where the database is:

```ts
const period = selection.kind === 'all'
  ? await allTimePeriod(scope, { repositoryIds: access.visibleRepositoryIds })
  : periodOfDays(selection.days);
```

*Alternatives considered.* A sentinel number (`days = 0` or `Infinity`) keeps every signature but
silently produces garbage anywhere `days` is used arithmetically — `periodOfDays`, the granularity
thresholds, the `Last ${days} days` label — and the compiler cannot find those places. Resolving to
a day count at parse time was rejected for two reasons: parsing is synchronous and coverage is a
read, and a resolved number cannot label itself "All time" or re-resolve as coverage extends.

### D2 — All time starts at the earliest activity held, not at `coverageStart`

`allTimePeriod` reads `MIN(COALESCE(a.merged_at, a.opened_at))` over `pr_analysis` within the
viewer's visible repositories — the earliest thing we actually hold — and returns
`{ start, end: now, label: 'All time' }`. It returns `null` when the scope has no rows at all, and
the surface then renders its existing cold start state rather than an empty range (spec scenario
"All time in a workspace with no coverage at all").

Deriving the start from the data rather than from `repositories.history_covered_from` avoids
reconciling two notions of "how far back": a repository with `history_complete = true` and
`covered_from = null` has been walked to its first pull request and bounds nothing, so a `MIN` over
coverage columns would have to special-case it. The `MIN` over analysis rows is exact by
construction. It also means the range never claims coverage the surfaces cannot draw.

`syncStatus().coverageStart` keeps its current meaning and keeps driving `CoverageNotice`. Over an
all-time range the notice therefore fires exactly when some repository's coverage was never
deepened — which is the behavior the spec asks for, with no new notice logic.

The start is floored to the bucket boundary of the resolved granularity before the series query, so
an all-time month series does not open on a partial first bucket that reads as a dip.

### D3 — Granularity derives from the selection, and all time derives month

`parseGranularity(value, days)` becomes `parseGranularity(value, selection)`: an explicitly chosen
granularity still wins at every period (that is what `chosenGranularity` is for and it is unchanged),
and the derived default for `{ kind: 'all' }` is `month`. Deriving from the *selection* rather than
from the resolved day count keeps the derivation pure and keeps `ChartView.granularity` — a getter
with no database access — working as it does today.

A viewer who explicitly picks day granularity over five years gets ~1800 buckets. That is their
choice, it is already expressible today via the URL, and this change does not add a cap; see Risks.

### D4 — Every surface loads coverage it already loads

The team view, the personal view, and the pull request list already call `syncStatus` and (on the
team view) `listCoverage`. `allTimePeriod` is one additional scoped query, issued inside the
existing `Promise.all` rather than before it, so the all-time path costs one round trip and not one
serialized await. A contributor detail view resolves against the same workspace-visible scope as the
other surfaces — all time means the workspace's history, not that person's first pull request, so
two people's all-time charts share an x-axis.

### D5 — Offset pagination with a total, not a cursor

`listPullRequests` gains `page`/`pageSize` (default 50) and a sibling `countPullRequests` that runs
the same predicate through `buildPredicate` — one builder, two queries, so a filter can never apply
to the rows and not to the count. The page renders the real total, page numbers, and prev/next links
built through the existing `link()` helper so every filter survives paging.

Cursor/keyset paging was considered and rejected for now: the sort key is the expression
`COALESCE(a.merged_at, a.opened_at)`, so a keyset predicate needs that expression plus a tiebreaker
and an expression index to be worth anything, and it cannot render "page 7 of 40" — which is most of
the value of the list over a long range. Offset paging degrades on deep pages; a viewer paging to
depth 10,000 by hand is not the case to design for, and the filters that matter (repository, author,
team, complexity) all narrow before the offset applies.

Pagination is a behavior change at every period, not only all time — the 200-row cap silently
truncated a busy 90-day window too. That is intentional and is why it is specified as a change to
the list requirement rather than as an all-time special case.

### D6 — All time is not a mode

There is no `mode=history`, no separate route, no second navigation, and no chart that exists only
at all time. It is one more value of the period control, which is why the spec change lands on the
existing period requirement. This keeps a shared link a single URL and keeps every existing filter,
drill-through, and granularity control working without a second code path.

## Risks / Trade-offs

- **Long-range series are slower than any query the product runs today.** → Ranges widen; query
  shapes do not. `pr_analysis (workspace_id, merged_at)` and the per-repository/per-author variants
  already cover the scans. Measure the team view at all time on the largest available workspace
  before merging; if a series is slow, add the index the plan asks for rather than pre-aggregating.
- **A viewer picks day granularity over years** and renders thousands of buckets. → Already possible
  today by hand-editing the URL; the derived default (D3) means nobody arrives there by accident. If
  it proves a problem, cap the derived-plus-chosen combination in a follow-up rather than removing
  the control.
- **Offset paging degrades on deep pages.** → Accepted (D5). Revisit as keyset paging if a real
  workspace pages deep enough to notice.
- **All-time charts are mostly uncovered when history was never deepened**, and could read as "the
  team did nothing in 2023". → The existing uncovered-bucket treatment (`analytics-dashboard`,
  "A chart's earlier buckets are outside coverage") and `CoverageNotice` already distinguish
  uncovered from empty; D2 keeps them fed with unchanged inputs.
- **The resolved range moves between two requests** while a history sync runs, so a reloaded
  all-time page is not byte-identical to the one before it. → Intended and specified; the surface
  states the resolved start date so the change is legible rather than mysterious.
- **`MIN` over analysis rows is a scan on a workspace with no matching index.** → It is one
  aggregate per all-time request over an indexed workspace column; if it shows up in a profile, it
  is a natural thing to memoize per workspace for a short TTL, which needs no spec change.

## Migration Plan

No data migration and no schema change. Deploy is one release; rollback is a revert.

Sequencing that keeps the tree green at every step: introduce `PeriodSelection` and thread it
through view state and the surfaces with `{ kind: 'all' }` unreachable (no UI option yet); add
`allTimePeriod` and the resolution branch; add pagination to the list and its count; then add
`'all'` to `PERIOD_OPTIONS`, which is the single line that makes the feature reachable.

`tests/surfaces/view-state.test.ts` asserts today that `parsePeriodDays('365')` falls back to 30.
The equivalent assertion survives as "an unrecognized period falls back to the 30-day default";
`'all'` becomes a recognized value rather than a rejected one.

## Open Questions

- The list's page size (D5 proposes 50) is a presentation choice that can be tuned after seeing a
  real all-time list; it changes no spec scenario and no task.
