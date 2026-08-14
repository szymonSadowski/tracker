## 1. The period becomes a selection

Sequenced so the tree stays green: `{ kind: 'all' }` is representable and threaded everywhere before
anything can produce it. Nothing in this group changes what a viewer sees.

- [x] 1.1 Add `PeriodSelection = { kind: 'days'; days: number } | { kind: 'all' }` to `src/ui/format.ts`, and split the period choices into the fixed-length options and the all-time option so `PERIOD_OPTIONS` keeps its numeric type for callers that still need it (design D1)
- [x] 1.2 Replace `parsePeriodDays` with `parsePeriodSelection` in `src/ui/view-state.ts`: `'all'` → all-time, a known day count → that count, anything else → the 30-day default. Keep the old export as a thin wrapper only if a caller still needs a number
- [x] 1.3 Change `parseGranularity` to take a `PeriodSelection`, deriving `month` for all time and keeping the existing day/week/month thresholds for fixed periods (design D3). An explicitly chosen granularity still wins
- [x] 1.4 Change `ChartViewState.days` / `ChartView.days` to `period: PeriodSelection`, update `with`, `href` (emit `period=all`; keep omitting the 30-day default), and the `granularity` getter
- [x] 1.5 Fix `ChartView.drillThrough` to carry `period=all` instead of stringifying a day count, so a bucket drill-through off an all-time chart lands on all time (design D1)
- [x] 1.6 Update `PeriodSelector` in `src/ui/components.tsx` to take the selection and render an option's own label ("7 days", "All time") rather than always appending "days"
- [x] 1.7 Update the four surfaces to pass the selection through unchanged: `app/w/[workspaceId]/page.tsx`, `me/page.tsx`, `people/[contributorId]/page.tsx`, `pulls/page.tsx`
- [x] 1.8 Update `tests/surfaces/view-state.test.ts`: unrecognized periods still fall back to 30; `'all'` parses as all-time; `href` and `drillThrough` round-trip it; granularity derives `month` for all time and is still overridden by a chosen value

## 2. Resolving all time

- [x] 2.1 Add `allTimePeriod(scope, { repositoryIds })` to `src/analysis/aggregate.ts`: `MIN(COALESCE(a.merged_at, a.opened_at))` over `pr_analysis` in the visible repositories, returning `{ start, end: now, label: 'All time' }`, or `null` when the scope holds no rows (design D2)
- [x] 2.2 Floor the resolved start to the bucket boundary of the resolved granularity before the series query, so an all-time month series does not open on a partial bucket (design D2)
- [x] 2.3 Resolve the selection to a `Period` on each of the four surfaces, issuing `allTimePeriod` inside the existing `Promise.all` rather than awaiting it first (design D4)
- [x] 2.4 Render the existing cold start state when all time resolves to `null`, rather than an empty range (spec: "All time in a workspace with no coverage at all")
- [x] 2.5 State the resolved range on the surface — the label carries "All time" plus the start date it resolved to (spec: "A viewer selects the all-time period")
- [x] 2.6 Confirm `CoverageNotice` needs no new logic at all time: `syncStatus().coverageStart` keeps its meaning, and the notice fires exactly when a repository's coverage was never deepened. Verify it offers the history sync to owners and that no ingestion is enqueued by rendering the page (spec: "All time on a workspace whose history was never deepened")
- [x] 2.7 Verify contributor detail resolves all time against the workspace-visible scope, so two people's all-time charts share an x-axis (design D4)
- [x] 2.8 Tests: all-time resolution picks the earliest held activity, not `coverageStart`; a scope with no rows returns `null`; a workspace whose coverage extends re-resolves to the new start

## 3. Paginating the pull request list

- [x] 3.1 Add `page`/`pageSize` (default 50) to `listPullRequests` in `src/analysis/aggregate.ts`, replacing the 200-row cap with `LIMIT`/`OFFSET` over the existing `COALESCE(a.merged_at, a.opened_at) DESC` ordering, with `pull_request_id` as a tiebreaker so a page boundary is stable (design D5)
- [x] 3.2 Add `countPullRequests` running the same `buildPredicate` output, including the state, work type, and complexity clauses, so the total can never disagree with the rows
- [x] 3.3 Render the real total, the current page, and prev/next links on `app/w/[workspaceId]/pulls/page.tsx`, built through the existing `link()` helper so period, team, repository, author, state, work type, and complexity all survive paging (spec: "A viewer moves to the next page")
- [x] 3.4 Replace the `pullRequests.length` count in the page's summary line with the total, and make the period phrasing handle all time instead of "in the last N days"
- [x] 3.5 Handle a page past the end: present an empty page with navigation back to a page that exists, rather than failing (spec: "A page beyond the last one is requested")
- [x] 3.6 Tests: paging preserves every filter; the total matches the filtered set; page boundaries neither duplicate nor drop a row; an out-of-range page renders empty; a bucket drill-through still lists exactly the bucket's pull requests

## 4. Make it reachable

- [x] 4.1 Add the all-time option to the period choices — the single change that puts the chip in front of a viewer (design "Migration Plan")
- [ ] 4.2 Walk the four surfaces at all time: cycle time and phases, throughput, churn composition, commit activity, distributions, work mix, and the complexity distribution and trend all draw over the full range with no chart excluded (spec: "A viewer selects the all-time period")
- [ ] 4.3 Verify uncovered buckets stay visually distinguished from empty ones over a long range, and that a churn series still states its own file-diff coverage start
- [x] 4.4 Check a shared all-time URL opened by a member with narrower repository visibility resolves against that member's scope

## 5. Performance and close-out

- [ ] 5.1 Measure the team view and the pull request list at all time on the largest workspace available; capture query timings for the series and the count
- [ ] 5.2 If a series or the count is slow, add the index the plan asks for rather than pre-aggregating; record what was measured and what was added (design "Risks")
- [x] 5.3 Run the full test suite and lint; update any test that assumed the 200-row cap or a numeric period
- [ ] 5.4 Settle the list page size against a real all-time list (design "Open Questions")
