## Purpose

Defines how the product selects, configures, and talks to the language model provider that every AI
feature runs through, so that provider choice is a deployment decision rather than a code one, and so
that an absent or unhealthy provider is a named, visible state instead of a failure.

## ADDED Requirements

### Requirement: The model provider is selected by configuration

The system SHALL determine which model provider AI features use from configuration, not from code.
Configuration SHALL carry, at minimum, the provider identity, an endpoint, a credential, and a
default model. The system SHALL support an OpenAI provider, an Anthropic provider, an
OpenAI-compatible gateway, and a batching Anthropic provider. A provider identity SHALL determine
whether results arrive within the job that dispatched them or later, and that difference SHALL be
stated by the identity rather than inferred.

#### Scenario: A deployment changes provider

- **WHEN** the configured provider identity is changed from one synchronous provider to another
- **THEN** every AI feature issues its requests to the new provider using its model
- **AND** no feature code changes, and no stored result is altered by the switch beyond becoming
  stale in the ordinary way that a model change makes it stale

#### Scenario: A provider is selected for when it answers

- **WHEN** a deployment selects the batching Anthropic identity
- **THEN** requests are accepted and answered after the batch completes
- **AND** selecting the non-batching Anthropic identity issues the same requests to the same model
  and answers within the dispatching job

#### Scenario: An OpenAI-compatible provider is configured

- **WHEN** the deployment configures an OpenAI-compatible provider with an endpoint, credential, and
  model
- **THEN** every AI feature issues its requests to that endpoint using that model

#### Scenario: The Anthropic provider is configured

- **WHEN** the deployment selects the Anthropic provider with a credential and model
- **THEN** every AI feature issues its requests to Anthropic using that model
- **AND** no change to feature behavior is required for the switch

#### Scenario: A feature overrides the default model

- **WHEN** a feature is configured with its own model, distinct from the default model
- **THEN** that feature's requests use the feature's model
- **AND** other features continue to use the default model

#### Scenario: An unknown provider identity is configured

- **WHEN** configuration names a provider the system does not support
- **THEN** startup fails with an error naming the offending configuration value
- **AND** the system does not fall back to another provider silently

### Requirement: An unconfigured provider is a named state, not a failure

The system SHALL treat "no provider is configured" as a distinct, reportable state. When no provider
is configured, AI features SHALL NOT run and SHALL NOT produce errors in normal operation. Every
non-AI capability SHALL be unaffected.

#### Scenario: No provider is configured

- **WHEN** the deployment sets no provider configuration
- **THEN** AI features report themselves as unconfigured
- **AND** no AI request is attempted
- **AND** no job fails on account of the missing configuration

#### Scenario: An owner inspects an unconfigured deployment

- **WHEN** a workspace owner views AI feature state on a deployment with no provider configured
- **THEN** they are told the provider is not configured, distinctly from the provider being
  unavailable or the feature being turned off

#### Scenario: Deterministic surfaces on an unconfigured deployment

- **WHEN** no provider is configured
- **THEN** every latency, throughput, churn, and size metric is computed and displayed normally

### Requirement: Provider differences are invisible above the provider boundary

The system SHALL expose a single request contract to AI features: a stable instruction block, a
per-item payload, a constrained output shape, and a per-item result that is either a structured value
or a failure. Whether a provider fulfils a request synchronously or through a batch mechanism SHALL
NOT change what a feature stores or displays.

#### Scenario: The same feature runs on both providers

- **WHEN** a feature runs against an OpenAI-compatible provider and then against Anthropic over the
  same inputs
- **THEN** the stored result shape, failure representation, and displayed output are identical in
  kind
- **AND** any difference in stored values is attributable to the model, not the transport

#### Scenario: A provider has no batch mechanism

- **WHEN** the configured provider offers no batch mechanism
- **THEN** requests are still fulfilled as background work, item by item within the configured
  concurrency and rate bounds
- **AND** results are matched back to their items by a stable per-item identifier

#### Scenario: A provider fulfils work as a batch

- **WHEN** the configured provider offers a batch mechanism
- **THEN** work is submitted as a batch and collected once the batch has finished
- **AND** results are matched back to their items by the same stable per-item identifier

#### Scenario: A feature starts a run

- **WHEN** a feature starts a run of AI work
- **THEN** it does so without knowing whether the provider batches or not
- **AND** the call returns once the work is scheduled, not once it is finished

### Requirement: Every request is bounded and structurally constrained

The system SHALL bound each AI request by a maximum output size and a request timeout, and SHALL
require a constrained output shape. A response that does not conform to the required shape SHALL be
a per-item failure and SHALL NOT be coerced into a valid value.

#### Scenario: A response does not conform

- **WHEN** a provider returns output that does not match the required shape
- **THEN** the item is recorded as failed with the reason
- **AND** no value is written for that item

#### Scenario: A request exceeds its timeout

- **WHEN** a provider does not respond within the configured timeout
- **THEN** the item is recorded as failed
- **AND** the item remains eligible on a later run

#### Scenario: A provider returns a rate limit or transient error

- **WHEN** a provider returns a rate limit or transient error
- **THEN** the system retries within its configured bounds
- **AND** items still unresolved after retries remain eligible on a later run

### Requirement: Credentials are handled safely and payloads are declared per feature

The system SHALL read provider credentials from configuration only, SHALL NOT log them, and SHALL
NOT include them in any user-visible surface. Each AI feature SHALL declare what its payload may
contain, and the provider layer SHALL send nothing beyond what the calling feature supplies.

#### Scenario: A provider error is logged

- **WHEN** a provider request fails and the failure is logged
- **THEN** the log records the provider, the model, and the failure reason
- **AND** the log contains no credential

#### Scenario: A provider request is built

- **WHEN** the provider layer builds a request
- **THEN** it transmits only the instruction block, the output shape, and the per-item content the
  feature supplied
- **AND** it adds no content of its own

#### Scenario: A deployment inspects what a feature sends

- **WHEN** a deployment needs to know whether an AI feature transmits source code
- **THEN** the answer is a property of that feature's own specification, not of the provider layer

### Requirement: All AI work is asynchronous and never blocks a request

The system SHALL perform every model call as background work. No user-facing request SHALL wait on a
model call, and no user-facing surface SHALL trigger one. AI-derived surfaces SHALL render from
stored results only.

#### Scenario: A viewer opens an AI-derived surface

- **WHEN** a viewer opens a surface that displays AI-derived data
- **THEN** the page renders from stored results
- **AND** no model call is made while rendering it

#### Scenario: A pull request has no result yet

- **WHEN** a viewer opens a surface for an item whose AI work has not run yet
- **THEN** the item is shown as pending
- **AND** the page does not wait for the result

#### Scenario: An owner enables an AI feature

- **WHEN** a workspace owner turns an AI feature on
- **THEN** the request completes immediately
- **AND** results appear on the relevant surfaces as the background work proceeds

#### Scenario: Background work is interrupted

- **WHEN** the process running AI background work restarts mid-run
- **THEN** no completed result is lost
- **AND** items that had not completed remain eligible on a later run

### Requirement: Provider access is server-side only

The system SHALL confine all provider configuration and all provider requests to server-side
execution. No provider credential, endpoint, or model identifier SHALL be exposed to a browser, and
no browser-originated request SHALL be able to cause arbitrary content to be sent to the provider.

#### Scenario: A page that displays AI data is served

- **WHEN** a page displaying AI-derived data is delivered to a browser
- **THEN** the delivered code and data contain no provider credential, endpoint, or model identifier

#### Scenario: Client code attempts to use the provider

- **WHEN** browser-executed code attempts to reach the provider layer
- **THEN** it cannot: no such path is exposed

#### Scenario: A user submits an AI-related action

- **WHEN** a user submits an action affecting AI data, such as correcting a result
- **THEN** the action is authorized on the server
- **AND** it cannot cause arbitrary user-supplied content to be sent to the provider
