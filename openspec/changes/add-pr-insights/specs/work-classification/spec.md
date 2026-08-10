## ADDED Requirements

### Requirement: Classification runs through the configured shared provider

The system SHALL obtain the model provider for classification from the deployment's shared provider
configuration rather than binding classification to one vendor. Changing the configured provider
SHALL NOT change the taxonomy, the stored classification shape, the confidence threshold, or any
derived ratio.

#### Scenario: The configured provider is changed

- **WHEN** a deployment changes its configured model provider
- **THEN** subsequent classification runs use the new provider
- **AND** existing stored classifications are retained unchanged

#### Scenario: Classification runs on a synchronous provider

- **WHEN** the configured provider offers no batch mechanism
- **THEN** classification is fulfilled item by item within its configured bounds
- **AND** each result is stored in the same shape as a batch-produced result

### Requirement: Classification spend is bounded by the shared spend gate

The system SHALL bound classification spend through the same mechanism that bounds insight spend, so
that both features account for spend identically. Recorded spend SHALL reflect work the provider
delivered rather than work dispatched to it, SHALL cover the affordable part of a batch rather than
refusing all of it, and SHALL reset when a spend period elapses.

#### Scenario: Part of a classification batch is affordable

- **WHEN** the remaining spend bound covers some but not all of the pull requests awaiting
  classification
- **THEN** the affordable ones are classified and the remainder stay eligible

#### Scenario: Classification is dispatched but not yet delivered

- **WHEN** classification has been dispatched to the provider and no result has yet been returned
- **THEN** those pull requests are not dispatched again
- **AND** recorded spend does not yet include them

#### Scenario: Fewer requests are built than were eligible

- **WHEN** some eligible pull requests are dropped while assembling a classification batch
- **THEN** recorded spend covers only the requests actually sent

## MODIFIED Requirements

### Requirement: Classification failures degrade to absence, never to a default

The system SHALL represent a pull request that could not be classified as unclassified. The system
SHALL NOT assign a fallback work type, and SHALL NOT count an unclassified pull request as any type.
The system SHALL distinguish, on any surface reporting classification state, between a provider that
is unavailable, a provider that is not configured, and classification being turned off.

#### Scenario: The provider is unavailable

- **WHEN** the classification provider is unreachable or returns an error after retries
- **THEN** the affected pull requests remain unclassified
- **AND** the pull requests are eligible for classification on a later run

#### Scenario: No provider is configured

- **WHEN** no model provider is configured for the deployment
- **THEN** no classification is attempted and no classification job fails on that account
- **AND** classification state reports that the provider is not configured, distinctly from the
  provider being unavailable and from classification being turned off

#### Scenario: An unclassified pull request reaches a surface

- **WHEN** an unclassified pull request appears in a list
- **THEN** its work type is shown as unavailable rather than as a default type
