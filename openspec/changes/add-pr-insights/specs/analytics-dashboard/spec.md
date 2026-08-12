## ADDED Requirements

### Requirement: The pull request list presents complexity at a glance

The system SHALL present, on each pull request entry in the list, its complexity band and its
description, and SHALL let a viewer filter the list by complexity band. The band and the description
SHALL occupy separate columns, and the description SHALL be shown in full — wrapped across as many
lines as it needs, with the entry growing to contain it — rather than truncated to a preview that
has to be expanded to be read. An entry with no insight SHALL show its complexity and description as
unavailable.

#### Scenario: A viewer scans the pull request list

- **WHEN** a viewer opens the pull request list for a period in which insights exist
- **THEN** each entry shows its complexity band in one column and its description in another
- **AND** the description is legible in full without the viewer expanding anything

#### Scenario: A description is longer than one line

- **WHEN** an entry's description does not fit the width available to it
- **THEN** it wraps and the entry grows taller, rather than being cut off with an ellipsis

#### Scenario: An entry has no insight

- **WHEN** a pull request in the list has no insight
- **THEN** its complexity and description are shown as unavailable rather than as a default value
- **AND** every other column for that entry is unaffected

#### Scenario: An entry is awaiting its insight

- **WHEN** insights are enabled and a pull request's analysis has been requested but not yet completed
- **THEN** its complexity and description are shown as pending, distinctly from unavailable
- **AND** opening the list does not cause its insight to be generated

#### Scenario: A viewer filters by complexity

- **WHEN** a viewer filters the list to high complexity
- **THEN** the list contains exactly the pull requests whose stored complexity band is high
- **AND** pull requests without an insight are excluded rather than treated as low

#### Scenario: Insights are unavailable for the workspace

- **WHEN** a workspace has insights turned off, or no model provider is configured
- **THEN** the list states which of the two applies and how to resolve it
- **AND** every other column and filter continues to work

#### Scenario: Insights are configured and on but nothing has succeeded

- **WHEN** a workspace has insights on and a provider configured, every attempt so far has failed,
  and nothing is outstanding
- **THEN** the list says so and points at the failed entries, which each carry their own reason
- **AND** it does not assert a provider fault, which nothing has established

#### Scenario: The same state is described identically wherever it appears

- **WHEN** the same insight availability is presented on the pull request list, in workspace
  settings, and on the complexity distribution
- **THEN** each names that state consistently, rather than each surface wording it independently

### Requirement: A viewer can request analysis of a pull request from the list

The system SHALL offer, on each pull request entry that has no insight and none in flight, a control
that requests analysis of that pull request. The control SHALL return without waiting on the model, and
the entry SHALL then read as pending. The control SHALL NOT appear where insights are off for the
workspace or no provider is configured.

#### Scenario: A viewer requests analysis

- **WHEN** a viewer activates the analyze control on a pull request without an insight
- **THEN** the entry reads as pending on the next render, before any job has run, without the page
  waiting on a model
- **AND** it continues to read as pending once a run is dispatched for it, with no interval in which
  it reads as though nothing had been asked
- **AND** the insight appears on that entry once it has been generated
- **AND** if the request is given up on before a run is dispatched, the entry offers the control again

#### Scenario: A viewer requests analysis of a pull request already in flight

- **WHEN** a viewer activates the analyze control on an entry whose analysis is already in flight
- **THEN** the entry continues to read as pending and no additional analysis is started

#### Scenario: The workspace spend bound is reached

- **WHEN** a viewer requests analysis and the workspace's spend bound leaves no room for it
- **THEN** the viewer is told the bound was reached rather than the entry silently staying unanalyzed
- **AND** no provider call is made and no diff is retrieved

#### Scenario: Insights are off or unconfigured

- **WHEN** a workspace has insights turned off, or no model provider is configured
- **THEN** no analyze control is offered on any entry

#### Scenario: A viewer without read access

- **WHEN** a request to analyze names a pull request the viewer cannot read
- **THEN** it is refused server-side regardless of what the browser sent

### Requirement: A pull request's full description and rationale are available on demand

The system SHALL make a pull request's full description, complexity score, and score rationale
available from its entry, and SHALL indicate when a score was corrected by a workspace owner.

#### Scenario: A viewer expands a pull request

- **WHEN** a viewer opens the detail for a pull request that has an insight
- **THEN** they see the full description, the complexity score, and the rationale for that score

#### Scenario: A score was corrected

- **WHEN** a pull request's complexity score was corrected by a workspace owner
- **THEN** the detail shows the corrected score and marks it as human-corrected

#### Scenario: An insight was formed from a partial view

- **WHEN** an insight was produced from part of the change rather than all of it
- **THEN** the detail says so
- **AND** the score is presented as formed from that partial view

#### Scenario: A viewer expands a pull request without an insight

- **WHEN** a viewer opens the detail for a pull request that has no insight
- **THEN** the detail states that no insight is available and why, where the reason is known

### Requirement: Complexity is presented as a distribution over time

The system SHALL present the distribution of complexity bands across merged pull requests per period
bucket, SHALL report how many pull requests in each bucket have no insight, and SHALL let a viewer
drill into the pull requests behind any band in any bucket. Because insights are generated on request
rather than swept, the distribution describes the pull requests someone chose to analyze; the surface
SHALL state how many of the bucket's pull requests that is, rather than presenting the shares as
describing all of them.

#### Scenario: A viewer opens the complexity distribution

- **WHEN** a viewer opens the complexity distribution for a team over a quarter
- **THEN** they see the share of merged pull requests in each complexity band per bucket
- **AND** they see how many of the bucket's merged pull requests those shares are computed over

#### Scenario: Part of a bucket has no insight

- **WHEN** some merged pull requests in a bucket have no insight
- **THEN** the distribution is computed over the pull requests that do

### Requirement: Complexity is presented as a trend over time

The system SHALL present the mean complexity score of merged pull requests per period bucket, as a
series, on both the personal view and the team view. Because insights are generated on request
rather than swept, the trend describes the pull requests someone chose to analyze; every presentation
of it SHALL state how many of the bucket's merged pull requests the mean was computed over. A bucket
with no analyzed pull request SHALL be absent from the series rather than being reported as zero.

This requirement is in addition to the complexity distribution, which is unchanged and stays where
it is: the distribution answers what mix of work a period contained, and the trend answers whether
the work is getting harder.

#### Scenario: A viewer opens the personal view

- **WHEN** a viewer opens their own work over a period in which some of their merged pull requests
  have insights
- **THEN** they see mean complexity per bucket as a trend
- **AND** they see how many of each bucket's merged pull requests it was computed over

#### Scenario: A viewer opens the team view

- **WHEN** a viewer opens a team's work over the same kind of period
- **THEN** the same trend is presented for that team, alongside the complexity distribution

#### Scenario: A bucket has no analyzed pull request

- **WHEN** no merged pull request in a bucket carries an insight
- **THEN** that bucket has no point in the trend rather than a point at zero
- **AND** the gap is not drawn as a fall to the bottom of the scale

#### Scenario: A bucket was barely analyzed

- **WHEN** a bucket's mean is computed over a small fraction of its merged pull requests
- **THEN** the count it was computed over is shown, so the point is not read as describing all of
  that bucket's work
- **AND** the bucket reports how many have none

#### Scenario: Most of a bucket has no insight

- **WHEN** the analyzed pull requests are a small share of a bucket's merged pull requests
- **THEN** the bucket does not present its shares as describing the bucket's work as a whole

#### Scenario: A bucket has no insights at all

- **WHEN** no merged pull request in a bucket has an insight
- **THEN** the bucket's distribution is absent rather than zero

#### Scenario: A viewer drills into a band

- **WHEN** a viewer selects the high complexity segment of a bucket
- **THEN** they see exactly the pull requests in that bucket whose complexity band is high
