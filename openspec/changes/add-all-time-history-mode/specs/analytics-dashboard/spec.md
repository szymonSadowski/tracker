## MODIFIED Requirements

### Requirement: Time period is an explicit control

The system SHALL let the viewer choose the time period for every metric surface, and SHALL state
the active period on the surface. The choices SHALL include an all-time period covering the whole
of the workspace's ingested history in addition to the fixed-length periods. An all-time period
SHALL resolve to a range beginning at the earliest recorded pull request coverage across the
repositories the viewer may see and ending at the present, rather than to a fixed number of days,
and SHALL re-resolve as coverage extends. When the chosen period extends earlier than the
workspace's synced coverage, the surface SHALL say so rather than presenting the uncovered portion
as though it held no activity. Choosing a period SHALL NOT itself start any ingestion.

#### Scenario: A viewer changes the period

- **WHEN** a viewer switches from 30 days to 7 days
- **THEN** all metrics on the surface recompute for the new period
- **AND** the displayed period label reflects the change

#### Scenario: A viewer selects a period reaching before synced coverage

- **WHEN** a viewer chooses a period beginning earlier than the workspace's coverage start
- **THEN** the surface states that the period is only partially covered, and from when data exists
- **AND** the viewer is offered the history sync that would extend coverage

#### Scenario: A viewer selects the all-time period

- **WHEN** a viewer chooses all time on a metric surface
- **THEN** every metric and chart on the surface recomputes over the range from the earliest
  recorded coverage to the present
- **AND** the surface states the range that all time resolved to, including its start date

#### Scenario: All time on a workspace whose history was never deepened

- **WHEN** a viewer chooses all time in a workspace whose coverage begins at the default backfill
  window rather than at the repository's first pull request
- **THEN** the surface presents the covered range and states that earlier history has not been
  ingested
- **AND** the viewer is offered the history sync that would extend coverage
- **AND** no ingestion is started by the act of choosing all time

#### Scenario: All time in a workspace with no coverage at all

- **WHEN** a viewer chooses all time in a workspace where no pull request coverage is recorded
- **THEN** the surface presents its cold start state naming the missing prerequisite
- **AND** does not present an empty range as a period in which nothing happened

#### Scenario: Coverage extends while all time is selected

- **WHEN** a history sync extends coverage earlier and the viewer reloads an all-time surface
- **THEN** the resolved range begins at the newly extended coverage start

#### Scenario: All time derives a readable granularity

- **WHEN** a viewer opens an all-time chart without having chosen a granularity
- **THEN** the chart is bucketed by month
- **AND** the viewer may still switch to day or week granularity without changing the period

#### Scenario: A shared all-time link

- **WHEN** a viewer shares the URL of an all-time surface and another member opens it
- **THEN** the recipient sees the all-time period, resolved against the coverage of the
  repositories that recipient may see

### Requirement: The pull request list is filterable and links out to GitHub

The system SHALL present the underlying pull requests for any metric surface, filterable by
repository, author, team, and state, with each entry linking to the pull request on GitHub. The
list SHALL be presented in pages rather than as a single truncated set, SHALL state how many pull
requests match the current period and filters, and SHALL let the viewer move through the pages
without losing the period or any filter. A page SHALL NOT silently omit matching pull requests.

#### Scenario: A viewer drills into a metric

- **WHEN** a viewer opens the pull request list from a team metric
- **THEN** the list contains exactly the pull requests that metric was computed from

#### Scenario: A viewer opens a pull request

- **WHEN** a viewer selects a pull request entry
- **THEN** they are taken to that pull request on GitHub

#### Scenario: More pull requests match than fit on one page

- **WHEN** the current period and filters match more pull requests than a page holds
- **THEN** the list states the total number of matches and presents the first page
- **AND** offers navigation to the remaining pages

#### Scenario: A viewer moves to the next page

- **WHEN** a viewer advances a page while a period, team, repository, author, state, work type, or
  complexity filter is active
- **THEN** the next page is drawn from the same filtered set with every filter still applied
- **AND** the period selection is unchanged

#### Scenario: The list is opened over all time

- **WHEN** a viewer opens the pull request list with the all-time period selected
- **THEN** the list pages through every ingested pull request matching the filters, not a capped
  subset
- **AND** states the total it is paging through

#### Scenario: A page beyond the last one is requested

- **WHEN** a page is requested past the end of the matching set
- **THEN** the surface presents the list as empty at that page rather than failing
- **AND** offers navigation back to a page that exists
