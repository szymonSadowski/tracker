## Purpose

Answers what a pull request *is* at a glance — how involved the change was, and what it did in one
sentence — as a model-written reading of already-stored pull request data, deliberately short of a
code review and structurally unable to move a deterministic metric.

## ADDED Requirements

### Requirement: A pull request insight is a complexity score, a band, a description, and a rationale

The system SHALL produce, for a pull request, an insight consisting of: an integer complexity score
from 1 to 5; a complexity band of low, medium, or high derived from that score; a one-sentence
description of what the change does; and a short rationale for the score. The band SHALL be a closed
set. A score outside 1–5, a band outside the set, or a missing description SHALL be an insight
failure.

#### Scenario: An insight is produced

- **WHEN** a pull request is submitted for insight generation
- **THEN** it receives one complexity score, one band, one description, and one rationale
- **AND** all four are stored against that pull request

#### Scenario: The model returns an out-of-range score

- **WHEN** the model returns a complexity score outside 1 to 5
- **THEN** the result is discarded and the pull request is left without an insight
- **AND** the failure is recorded for observability

#### Scenario: The model returns no description

- **WHEN** the model returns a result with an empty or missing description
- **THEN** the result is discarded and the pull request is left without an insight

#### Scenario: The band follows the score

- **WHEN** an insight carries a complexity score
- **THEN** its band is derived from that score by a fixed, documented mapping
- **AND** the same score always yields the same band

### Requirement: An insight is a glance, not a review

The system SHALL restrict insight output to describing what a change does and how involved it was.
Insights SHALL NOT assert correctness, quality, security, or risk, SHALL NOT recommend changes to
the code, and SHALL NOT reference individual lines or hunks.

#### Scenario: A description is produced

- **WHEN** a description is generated for a pull request
- **THEN** it states what the change does
- **AND** it makes no claim about whether the change is correct, safe, or well written

#### Scenario: An insight is displayed

- **WHEN** an insight appears on any surface
- **THEN** it is presented as a summary of the change
- **AND** it is not presented as review feedback or as an approval signal

### Requirement: Complexity is judged from the change's contents, not its size

The system SHALL form the complexity score from the content of the change — the diff — together with
its title, description, commit messages, and changed paths. The system SHALL NOT derive complexity
from line or file counts alone.

#### Scenario: A large mechanical change

- **WHEN** a pull request changes many lines in a repetitive, mechanical way
- **THEN** its complexity may be scored low despite its size

#### Scenario: A small intricate change

- **WHEN** a pull request changes few lines in a way the diff shows to be intricate
- **THEN** its complexity may be scored high despite its size

#### Scenario: A pull request has an empty description

- **WHEN** a pull request has no description
- **THEN** insight generation proceeds from its diff, title, commits, and changed paths

### Requirement: Diff content is fetched for generation, bounded, and never stored

The system SHALL retrieve a pull request's diff at insight generation time and SHALL NOT persist
diff content. The system SHALL bound what is sent by excluding the workspace's configured excluded
paths, by limiting the number of files and the total and per-file size of the diff, and by omitting
content the source does not provide. When any bound or omission means the model saw less than the
whole change, the system SHALL record and display that the insight was formed from a partial view.

#### Scenario: An insight is generated

- **WHEN** insight generation runs for a pull request
- **THEN** its diff is retrieved, used to build the request, and discarded
- **AND** no diff content is written to storage

#### Scenario: A pull request exceeds a size bound

- **WHEN** a pull request's diff exceeds the configured file count or size bounds
- **THEN** the request carries the diff up to those bounds
- **AND** the resulting insight is recorded and displayed as formed from a partial view of the change

#### Scenario: A change touches excluded paths

- **WHEN** a pull request changes paths matching the workspace's excluded path patterns
- **THEN** those paths' contents are omitted from the request

#### Scenario: A binary or unavailable file is changed

- **WHEN** a changed file has no retrievable diff content
- **THEN** that file is omitted from the request rather than failing the insight

#### Scenario: Retrieval is unavailable

- **WHEN** a pull request's diff cannot be retrieved
- **THEN** no insight is produced for that pull request and none is inferred from its size
- **AND** the pull request remains eligible on a later run

#### Scenario: Retrieval competes with ingestion

- **WHEN** diff retrieval would consume API budget reserved for ingestion
- **THEN** insight generation pauses rather than consuming it

### Requirement: Classification remains free of source code

The system SHALL NOT include diff content in any classification request. The change in what insights
may transmit SHALL NOT widen what classification transmits.

#### Scenario: A classification request is built

- **WHEN** a classification request is built for a pull request
- **THEN** its payload contains titles, descriptions, commit messages, paths, and counts only
- **AND** it contains no diff content

### Requirement: Insights are versioned and content-addressed

The system SHALL record which prompt and model revision produced each insight, and SHALL NOT
regenerate an insight for a pull request whose insight inputs are unchanged and whose revision is
current, unless a member has asked for that pull request specifically. Content addressing decides
what unprompted work is worth doing; it SHALL NOT overrule a member who named a pull request.

#### Scenario: A pull request is unchanged since its insight

- **WHEN** insight generation selects work for itself and reaches a pull request whose title,
  description, commits, and changed paths are unchanged at the current revision
- **THEN** no provider call is made, no diff is retrieved, and the existing insight is retained

#### Scenario: A member asks about an unchanged pull request

- **WHEN** a member requests analysis of a pull request whose inputs are unchanged at the current
  revision
- **THEN** it is analyzed, because naming it is the decision that it is worth analyzing

#### Scenario: A pull request's code changes

- **WHEN** a pull request's commits change after its insight was produced
- **THEN** the pull request becomes eligible for a new insight

#### Scenario: Staleness is determined without retrieving the diff

- **WHEN** the system decides whether a pull request needs a new insight
- **THEN** it decides from stored data alone
- **AND** no diff is retrieved for a pull request that turns out not to need one

#### Scenario: The prompt revision changes

- **WHEN** the prompt or model revision is updated and a bulk re-run is triggered
- **THEN** insights at the older revision are recomputed
- **AND** each result records the new revision

### Requirement: Insight failures degrade to absence, never to a default

The system SHALL represent a pull request whose insight could not be produced as having no insight.
The system SHALL NOT assign a fallback complexity score, band, or description, and SHALL NOT infer
one from diff statistics.

#### Scenario: The provider is unavailable

- **WHEN** the provider is unreachable or returns an error after retries
- **THEN** the affected pull requests carry no insight
- **AND** they are eligible for insight generation on a later run

#### Scenario: No provider is configured

- **WHEN** no model provider is configured for the deployment
- **THEN** no insight is generated and none is inferred
- **AND** insight surfaces report that the provider is not configured

#### Scenario: A pull request without an insight reaches a surface

- **WHEN** a pull request with no insight appears in a list
- **THEN** its complexity and description are shown as unavailable rather than as a default value

### Requirement: Insights never alter a deterministic metric

The system SHALL keep every metric defined as deterministic independent of insights. Enabling,
disabling, re-running, or failing insight generation SHALL NOT change any latency, throughput, churn,
or size metric, and SHALL NOT change any classification-derived ratio.

#### Scenario: Insights are disabled for a workspace

- **WHEN** a workspace has insights turned off
- **THEN** all latency, throughput, churn, and size metrics are computed and displayed normally
- **AND** only insight-derived surfaces are unavailable

#### Scenario: A pull request's insight changes

- **WHEN** a pull request's complexity score changes on a re-run
- **THEN** its cycle time, churn, and size metrics are unchanged
- **AND** its work type and the ratios derived from it are unchanged

#### Scenario: Insight data is discarded

- **WHEN** all stored insights are deleted
- **THEN** every deterministic metric and every classification-derived ratio is unaffected

### Requirement: Insights are generated on request, never swept

The system SHALL generate an insight for a pull request only when a member has asked for that pull
request to be analyzed. The system SHALL NOT generate insights for a workspace's backlog automatically.
Enabling insights for a workspace SHALL permit generation rather than start it.

#### Scenario: Insights are enabled for a workspace

- **WHEN** a workspace owner turns insights on
- **THEN** no insight is generated and no diff is retrieved until a member requests one
- **AND** pull requests without insights show a control for requesting one

#### Scenario: A member requests an insight

- **WHEN** a member who can read a pull request requests that it be analyzed
- **THEN** the request returns without waiting on the model
- **AND** the pull request is reported as pending until a result is stored

#### Scenario: A member requests an insight twice

- **WHEN** a member requests analysis of a pull request whose analysis is already in flight
- **THEN** no second provider call is made and no additional spend is recorded

#### Scenario: A member who cannot read the pull request requests an insight

- **WHEN** a request names a pull request the caller cannot read
- **THEN** it is refused and no diff is retrieved

#### Scenario: A member requests analysis repeatedly

- **WHEN** one member requests analysis more often than the per-member rate allows
- **THEN** further requests are refused until the rate permits them
- **AND** the workspace's remaining spend bound is unaffected by the refused requests

#### Scenario: Insights are disabled for the workspace

- **WHEN** a workspace has insights turned off
- **THEN** no control for requesting analysis is offered
- **AND** a request naming a pull request in that workspace is refused

### Requirement: Insight work is bounded and observable

The system SHALL bound insight spend per workspace per period, SHALL run generation at no higher
priority than classification and lower than ingestion, and SHALL expose how many pull requests have
insights, are in flight, and have failed, together with the current revision. Recorded spend SHALL
reflect work the provider delivered, not work dispatched to it.

Where the system reports that insights are unavailable for a workspace, that report SHALL be
derived from what is outstanding as well as from what has failed. A workspace with analyses in
flight SHALL NOT be reported as unavailable, however many earlier attempts failed, and SHALL NOT be
described in terms of a provider fault that nothing has established.

#### Scenario: A set of requested pull requests is processed

- **WHEN** several pull requests have been requested for analysis
- **THEN** generation proceeds within the configured rate and spend bounds
- **AND** ingestion, analysis, and classification are not delayed by it

#### Scenario: A spend bound is reached

- **WHEN** a workspace reaches its configured insight spend bound for a period
- **THEN** insight generation pauses rather than failing
- **AND** the pause and its reason are visible to workspace owners

#### Scenario: Part of the requested work is affordable

- **WHEN** the remaining spend bound covers some but not all of the pull requests awaiting analysis
- **THEN** the affordable ones are analyzed
- **AND** the remainder stay eligible rather than being failed

#### Scenario: Work is dispatched but not yet delivered

- **WHEN** analysis has been dispatched to the provider and no result has yet been returned
- **THEN** those pull requests are not dispatched again
- **AND** recorded spend does not yet include them

#### Scenario: A dispatched run never delivers a result

- **WHEN** dispatched analysis returns no result within the run time limit
- **THEN** the affected pull requests become eligible to be requested again
- **AND** every surface reports them as awaiting a request rather than as pending, and offers the
  control that requests one
- **AND** no spend is recorded for the run that delivered nothing

#### Scenario: The run time limit suits the kind of dispatch that set it

- **WHEN** a run is dispatched by a provider that answers in place, and it is abandoned before
  delivering
- **THEN** its claim is reclaimed on a horizon sized to how long such a run can take, not to a batch
  provider's turnaround
- **AND** a run dispatched by a provider that answers later keeps a horizon that clears that
  provider's advertised turnaround
- **AND** neither horizon releases a claim while the run that holds it can still deliver, so no pull
  request is dispatched or billed twice

#### Scenario: Recorded spend is compared against what the provider reports

- **WHEN** the provider reports the usage a completed request consumed
- **THEN** the recorded spend for that workspace reflects the reported usage
- **AND** an estimate is used only where the provider reports no usage

#### Scenario: A spend period elapses

- **WHEN** a workspace's spend period ends
- **THEN** its recorded consumption for the new period starts from nothing
- **AND** a workspace paused only by the previous period's bound can generate insights again

#### Scenario: Attempts have failed while others are outstanding

- **WHEN** a workspace has failed attempts, no insight yet, and analyses still in flight
- **THEN** it is reported as having work outstanding rather than as unavailable
- **AND** the control that requests analysis stays available on the pull requests without one

#### Scenario: Every attempt has failed and nothing is outstanding

- **WHEN** a workspace has failed attempts, no insight, and nothing in flight
- **THEN** it is reported as unavailable, stating that the reason for each failure is on the pull
  request that failed
- **AND** the report does not attribute the state to a provider fault, which nothing has established

#### Scenario: An owner inspects insight state

- **WHEN** a workspace owner views insight state
- **THEN** they see the counts of pull requests with insights, pending, and failed, and the current
  revision

#### Scenario: Insights are off by default

- **WHEN** a workspace has never configured insights
- **THEN** insight generation is off
- **AND** no provider call is made and no diff is retrieved for that workspace

### Requirement: Enabling insights discloses that diffs are sent to the provider

The system SHALL state, where a workspace owner turns insights on, that enabling them sends the
content of the workspace's pull request diffs to the configured model provider, and SHALL name that
provider.

#### Scenario: An owner turns insights on

- **WHEN** a workspace owner opens the control that enables insights
- **THEN** they are told that diff content will be sent to the configured provider, and which
  provider that is

#### Scenario: Insights are turned off again

- **WHEN** a workspace owner turns insights off
- **THEN** no further diff is retrieved or transmitted for that workspace
- **AND** insights already stored remain visible until they are deleted

### Requirement: A complexity score can be corrected by a workspace owner

The system SHALL let a workspace owner override a pull request's complexity score, SHALL mark the
insight as human-corrected, and SHALL NOT overwrite a correction on a later automatic run.

#### Scenario: An owner corrects a score

- **WHEN** a workspace owner sets a pull request's complexity score
- **THEN** the pull request carries the corrected score and its derived band, marked as
  human-corrected
- **AND** insight-derived surfaces recompute using the corrected score

#### Scenario: A corrected pull request is re-run

- **WHEN** a bulk re-run passes over a human-corrected pull request
- **THEN** the corrected score is preserved

#### Scenario: A non-owner attempts a correction

- **WHEN** a workspace member who is not an owner attempts to override a complexity score
- **THEN** the request is rejected

### Requirement: An insight can be asked for again

The system SHALL let a member who can read a pull request request analysis of it again when it
already carries an insight, under the same spend bound, in-flight collapse, and per-member rate
limit as a first request. A repeat request SHALL replace the stored insight only when a result is
delivered, and SHALL NOT discard the existing one while the new run is outstanding. The system SHALL
NOT re-analyze a human-corrected pull request on request.

#### Scenario: A member asks for an insight again

- **WHEN** a member requests analysis of a pull request that already carries an insight
- **THEN** a run is dispatched for it and the request returns without waiting on the model
- **AND** the existing insight stays visible until the new result is stored

#### Scenario: A repeat request delivers a result

- **WHEN** a re-requested analysis returns a valid result
- **THEN** it replaces the stored insight, its band, description, and rationale

#### Scenario: A repeat request fails

- **WHEN** a re-requested analysis fails or never delivers
- **THEN** the pull request keeps the insight it already had rather than degrading to absence

#### Scenario: A human-corrected pull request is asked about again

- **WHEN** a member requests analysis of a pull request whose score an owner has corrected
- **THEN** no run is dispatched and the corrected score is preserved
