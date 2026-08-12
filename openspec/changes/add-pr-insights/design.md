## Context

See proposal.md — Why. The design-relevant state of the code:

- `src/classification/` is a complete AI feature: `model.ts` (taxonomy, content hash), `prompt.ts`
  (byte-stable instruction prefix + per-PR payload), `provider.ts` (the only importer of
  `@anthropic-ai/sdk`), `service.ts` (two-phase run), `store.ts`, jobs
  `workspace.classify_pull_requests` / `workspace.collect_classifications`, table
  `pr_classifications`, and ratios in `src/analysis/series.ts` + `src/ui/metric-charts.tsx`.
- `ClassificationProvider` is **batch-shaped** — `submit → ended → results` — because Anthropic
  Message Batches are half price and classification is latency-insensitive. The two-phase job
  structure exists to serve that shape.
- The provider is constructed as `new AnthropicClassificationProvider()` in
  `src/jobs/handlers/index.ts` with no arguments, so it depends on the SDK reading an implicit
  `ANTHROPIC_API_KEY`. **There is no AI entry in `src/config/env.ts` or `.env.example`.** Every
  deployment therefore runs classification dark: the job fails or no-ops, and nothing says why.
- `CLASSIFICATION_MODEL` is a hardcoded constant in `src/classification/model.ts`.

- **No diff text is stored anywhere.** `pr_files` holds `path`, `additions`, `deletions`, and
  `change_kind`; `pr_commit_files` the same per commit. Ingestion is GraphQL-first, and GraphQL's
  `files` connection returns no `patch`. Judging complexity from contents therefore requires fetching
  diffs that the database has never held (D7).
- `pull_requests` stores `head_ref` (a branch name) but no head SHA. `pr_commits` stores commit oids.

Two binding constraints:

1. OpenLLM is an OpenAI-compatible `/chat/completions` endpoint with **no batch mechanism**. The
   existing provider interface cannot express it.
2. Complexity must be judged from what a change contains, not from its line counts — which means the
   model reads the diff, and the payload rules both specs originally carried have to change.

## Goals / Non-Goals

**Goals:**

- One provider seam both AI features sit on, with the batch/synchronous difference absorbed below it.
- All AI work asynchronous and server-side: no model call in a request path, no credential or
  provider knowledge in the browser.
- Configuration-driven provider choice; "unconfigured" as a first-class, reportable state.
- Insights structurally isolated from deterministic metrics — the product must work identically with
  the AI tables empty, missing, or dropped.
- Complexity judged from what a change *does*, not how large it is.
- Reuse of classification's proven mechanics — content-addressed re-runs, spend bounds, degrade to
  absence, owner correction — rather than a second, differently-shaped set.

**Non-Goals:**

- A provider abstraction general enough for streaming, tool use, or multi-turn conversation. Both
  features are one-shot, structured-output, small-output calls.
- Per-workspace provider credentials. Provider configuration is per deployment.
- Migrating existing `pr_classifications` rows. A provider change does not invalidate them.
- Storing diffs. Patches are fetched, used, and discarded (D7).
- Any interactive or on-demand AI *execution* surface. A viewer never waits on a model (D1).
  On-demand *selection* — asking that a given pull request be analyzed, and getting a queued job for it
  — is in scope as of D12, and is a different thing.

## Decisions

### D1: All AI work is asynchronous; the queue is the async mechanism

No AI call ever happens in a request path. Every AI call happens inside a queued job, and every
feature interacts with AI work through one asynchronous shape — *start a run, results land later* —
regardless of which provider is configured.

`src/ai/run.ts` owns this and is the only place the provider difference is visible:

```ts
interface AiRunSpec<T> {
  task: AiTask;
  requests: readonly AiRequest[];
  /** Called per item as results land, inside the feature's own transaction. */
  onResult(outcome: AiOutcome): Promise<void>;
}

startRun(db, workspaceId, spec): Promise<{ runId: string }>;
```

- **Batch provider (Anthropic):** `startRun` submits the batch and enqueues a poll job, which
  re-enqueues itself until the batch has ended, then drains results through `onResult`. This is
  exactly today's `workspace.collect_classifications` behavior.
- **Sync provider (OpenLLM):** `startRun` runs the requests it was given *here*, inside the job
  that called it — which is already background work — at `AI_MAX_CONCURRENCY`, handing each result
  to `onResult` the moment it lands. Nothing is held between jobs: the feature's results table *is*
  the durable store, so a worker that dies mid-chunk loses only the items that had not completed,
  and they stay eligible.

  *Amended during implementation.* This decision originally had `startRun` enqueue a worker job per
  chunk. It cannot: a job payload is database rows, and for insights the request content is diff
  text that D7 forbids persisting. Chunking is therefore the feature's, at the job boundary D8
  already defines — only the feature knows how to select its next unit of work without writing
  content down.

Both paths are therefore reached only from inside a queued job. A feature service never branches on
provider kind, never blocks a request path, and never awaits a model on a page render.

*Alternative rejected (the earlier draft of this decision):* a `sync | batch` union that each feature
service branches on. It pushed the same branch into two services and made "does this block?" a
property of the deployment's configuration rather than a fixed property of the system.

*Alternative rejected:* calling the provider synchronously inside a route handler when a user opens a
pull request. It would put a multi-second model call — and a GitHub diff fetch (D7) — on a page
render, make spend a function of page views, and re-run the model on every refresh.

**Consequence for the UI:** every AI-derived surface reads stored results only. A pull request with
no insight yet renders as *pending*, not as a spinner waiting on a model, and opening a page never
triggers generation. As of D12 an explicit *click* may enqueue generation — it still never performs
it, and the response the browser gets back is a re-rendered row, never a model's output.

### D2: An `AiTask` describes the request; the adapter translates it

```ts
interface AiTask {
  instructionPrefix: string;   // byte-stable; carries the cache breakpoint
  schema: object;              // JSON Schema for the constrained output
  schemaName: string;
  maxTokens: number;
  model: string;
  effort?: 'low' | 'medium';
}
```

Each feature exports one `AiTask` and a per-item content string. The Anthropic adapter maps it to
`output_config.format.json_schema` + a `cache_control` breakpoint on the system block (exactly what
`provider.ts` does today); the OpenAI-compatible adapter maps it to `response_format:
{ type: 'json_schema', json_schema: { name, schema, strict: true } }` with the prefix as the system
message. `interpretResult` — parse, validate against the closed set, never coerce — moves to
`src/ai/` and is shared, because "the model returned something outside the set is a failure" is a
property of both features.

### D3: The OpenAI-compatible adapter is `fetch`, not a new dependency

One POST to `${baseUrl}/chat/completions`, `AbortSignal.timeout(...)`, bounded retry on 429/5xx with
jittered backoff, bounded concurrency across items. Matching what `src/github/http.ts` already does
for GitHub. Adding the `openai` package would buy nothing for a single endpoint and would pull a
second SDK into a codebase that has one.

### D4: Configuration, and what "unconfigured" means

New `ai` block in `src/config/env.ts`:

| Variable | Meaning |
| --- | --- |
| `AI_PROVIDER` | `openai-compatible` \| `anthropic`. **Unset ⇒ unconfigured.** |
| `AI_BASE_URL` | Required for `openai-compatible`. |
| `AI_API_KEY` | Required for both. |
| `AI_MODEL` | Default model for every feature. |
| `AI_CLASSIFICATION_MODEL`, `AI_INSIGHTS_MODEL` | Per-feature overrides. |
| `AI_REQUEST_TIMEOUT_MS`, `AI_MAX_CONCURRENCY`, `AI_MAX_RETRIES` | Sync-path bounds. |

`resolveProvider(): AiProvider | null` returns `null` when `AI_PROVIDER` is unset — the unconfigured
state — and **throws at startup** when it is set but incoherent (unknown identity, missing key,
`openai-compatible` without a base URL). Silence for "nothing asked for", a named failure for "asked
for something impossible".

Jobs treat `null` as a normal early return with a reason, never a thrown error, so an unconfigured
deployment produces no failing jobs and no retry churn. `CLASSIFICATION_MODEL` in
`src/classification/model.ts` stops being the source of truth and becomes the Anthropic default.
`CLASSIFICATION_VERSION` must be bumped when the resolved model changes — see R2.

### D5: Insights are a sibling table joined by key, and the app runs without them

New `src/insights/` mirroring `src/classification/`, new `pr_insights` and
`workspace_insight_settings` tables mirroring `pr_classifications` and
`workspace_classification_settings`. Not new columns on `pr_classifications`, and **no AI column on
`pull_requests` or on any analysis table**.

The migration comment on `0013_classification.sql` states the rule this follows: *"Probabilistic
results live in their own table, deliberately: nothing here may alter a deterministic metric, and
dropping the table leaves every other number intact."* Two probabilistic features in one table means
one revision bump, one spend bound, and one failure state covering two independently-versioned
prompts — and `DROP TABLE pr_insights` would take classification with it.

`pr_insights` columns: `workspace_id`, `pull_request_id`, `status`
(`pending` | `insighted` | `failed`), `complexity_score` (int, `CHECK BETWEEN 1 AND 5`),
`complexity_band` (`CHECK IN ('low','medium','high')`), `description`, `score_rationale`,
`failure_reason`, `diff_truncated` (bool, see D7), `run_id`, `dispatched_at`, `content_hash`,
`insight_version`, `human_corrected`, `corrected_by`, timestamps — with
`CHECK ((status = 'insighted') = (complexity_score IS NOT NULL))` mirroring the classification
table's invariant.

*Amended during implementation (D11).* `status` originally held `insighted | failed` only, and a row
existed only once a result had landed. That made "this pull request has work in flight" unrepresentable,
which on the batch path meant the same pull requests were selected and submitted again on every pass.
`pending` is written at dispatch alongside `run_id` and `dispatched_at`; it carries a NULL
`complexity_score`, so the invariant above holds unchanged. The row is still not a *result* — it is a
claim, and D11 defines how a claim that never resolves is reclaimed.

**Linked by key, in one direction only:**
`PRIMARY KEY (workspace_id, pull_request_id)` with
`pull_request_id uuid NOT NULL REFERENCES pull_requests (id) ON DELETE CASCADE`. The dependency
points from AI data to product data and never back. A pull request does not know it has an insight;
an insight cannot exist without a pull request; deleting a pull request takes its insight with it,
and deleting every insight leaves the pull request untouched.

**Running without AI is a structural property, not a code path.** Every read of insight data is a
`LEFT JOIN` producing `NULL`, exactly as `src/analysis/series.ts` already does for
`pr_classifications`. There is no query that requires the table to be populated, no metric that
divides by an insight count, and no page that fails when the join is empty. The three states a
surface distinguishes — *off*, *unconfigured*, *pending* — are all "the join returned nothing", read
alongside configuration and settings. This is verified directly rather than assumed: task 4.5 runs
the full deterministic suite with `pr_insights` empty, populated, and emptied again, asserting
byte-identical output. The rollback in the migration plan is `DROP TABLE`, and it must be boring.

### D6: The band is derived, never returned by the model

Fixed mapping: **1–2 → low, 3 → medium, 4–5 → high.** The model returns only `complexity` (1–5),
`description`, and `rationale`; the band is computed on write and stored alongside for cheap filtering
and grouping. Asking for both invites a model that returns `4` and `low`, which is a contradiction
with no correct resolution. Storing the derived band rather than deriving it at read time keeps the
list filter and the distribution query a plain index scan; a change to the mapping is a version bump
and a bulk re-run, which is the same mechanism a prompt change already uses.

### D7: Complexity is judged from the diff, which is fetched at generation time and never stored

Size is not complexity. A 900-line generated migration is trivial; a 30-line change to a lock
ordering is not. Scoring from `additions`/`deletions` would produce a number the existing size metric
already reports, dressed up as a judgement. So the model sees the actual diff.

This is a deliberate reversal of the "no source code leaves the system" rule the first draft of these
specs carried, and it is the single most consequential decision in this change. It is bounded as
follows.

**Where the diff comes from.** GitHub's REST `/repos/{o}/{r}/pulls/{n}/files` returns a `patch` per
file, and `src/github/rest.ts:200` already calls exactly this endpoint for file enumeration. The
primary ingestion path is GraphQL, whose `files` connection returns no patch, so patches are a REST
fetch made by the insight job — not a change to ingestion.

**It is fetched, used, and discarded.** Patches are never written to the database. The DB stays a
metrics store that happens to hold titles and paths, rather than becoming a partial mirror of the
customer's source at rest, backed up and replicated with it. The blast radius of the tracker
database is unchanged by this feature; only the provider sees code.

*Alternative rejected:* a `pr_file_patches` table. It makes bulk re-runs cheap — no re-fetch on a
prompt bump — at the cost of persisting customer source code indefinitely, with retention, deletion,
and access-control obligations that no other table here carries. The re-fetch cost is real (R7) and
is the price paid for that.

**Re-run detection does not require the diff.** Content-addressing cannot hash a payload it would
have to fetch in order to decide whether to fetch it. The insight hash therefore covers the
classification fields **plus the pull request's commit oids**, which `pr_commits` already stores: the
oids change if and only if the diff changes. Head SHA would be the natural key but `pull_requests`
stores only `head_ref`; the commit oid set is equivalent and already present. Hashing is therefore a
shared helper over an explicit field list (`src/ai/hash.ts`), not a shared function with a fixed one.

**Bounds on what is sent**, all enforced before the request is built:

| Bound | Value | Why |
| --- | --- | --- |
| Excluded paths | the workspace's existing `churnExclusionPatterns` | lockfiles, generated code, and vendored trees are already declared noise for churn; they are noise for complexity too |
| Max files | 50 | matches the path cap classification already uses |
| Max bytes per file | 16 KB | one oversized file cannot consume the whole budget |
| Max bytes total | 128 KB | bounds prompt spend per pull request |
| Binary / absent patch | skipped | GitHub omits `patch` for binary and very large files |

When any bound drops content, `diff_truncated` is set on the insight and the surface says the score
was formed from part of the change. A partial view is reported as partial rather than scored as if
complete — the same rule `files_truncated` already follows.

**Rate limits.** The insight job's REST calls go through the existing GitHub client and respect
`rateLimitSafetyThreshold`; insight generation pauses below it exactly as other non-urgent GitHub
work does. Insight generation must never consume the budget ingestion needs.

**The review boundary matters more now, not less.** The model reads the code and is still forbidden
to judge it — no correctness, quality, security, or risk claims, no line references, no suggestions.
That constraint is now the thing standing between "a summary" and "an unaccountable automated review
of an engineer's work", so it is stated in the prompt, enforced by the output schema (which has no
field such a claim could occupy), and tested.

### D8: A sync run is one job per chunk, not one job per pull request

A chunk job takes up to `INSIGHT_BATCH_SIZE` (25) eligible pull requests, fetches their diffs (D7),
runs them at `AI_MAX_CONCURRENCY` (default 4), writes each result as it lands, and re-enqueues while
eligible work remains.

*Amended during implementation (D12).* The chunk shape stands, but "eligible work" no longer means
"every pull request without an insight." Nothing enqueues this job on a timer; it is enqueued by an
explicit request, and it drains the pull requests that were asked for. A chunk carrying one item is
therefore the common case rather than a degenerate one, and the re-enqueue-while-work-remains rule
applies only to a requested set larger than one chunk. The reasoning below — row churn, priority,
drain budget — is unchanged, because it was always about the shape of the job, not its trigger.

Per-pull-request jobs would still put 25× the row churn through a queue whose
priority ordering already exists to keep this work behind ingestion. A chunk of 25 at concurrency 4
also fits inside `JOBS_DRAIN_BUDGET_MS` on the drain deployment path, which one job per 1000 pull
requests would not.

Priority: `INSIGHT_JOB_PRIORITY = 210`, below classification's 200, which is below the file fill-in's
150.

*Amended during implementation (D11).* This decision originally said spend is checked before the chunk
starts, using classification's estimate-then-pause mechanism, "because refusing to start is the safe
direction to be wrong in." Refusing to start is safe for the *whole chunk* only when the chunk is
all-or-nothing, and it is not: a workspace with 20 eligible pull requests and headroom for 12 should
generate 12, not zero. The gate takes the affordable prefix — `min(eligible, floor(headroom /
estimate))` — and pauses only when that prefix is empty. Refusing to start is still the safe direction
per item; it was never the safe direction per chunk, and as written it wedged a workspace that had
budget left.

### D9: Presentation reuses the shapes that already exist

- **List row** (`app/w/[workspaceId]/pulls/page.tsx`): a band chip + description truncated to one
  line; `UNAVAILABLE` from `src/ui/format.ts` when absent, exactly as absent metrics render today. A
  `complexity` search param joins the existing filter set.
- **Detail**: a native `<details>` on the row holding full description, score, rationale, and the
  truncation notice. The page is a server component and stays one; no client state, no request per
  expansion, no model call on expansion (D1).
- **Distribution**: `complexitySeries()` in `src/analysis/series.ts` modelled directly on the
  work-mix query — bucket, band counts, `withoutInsight` count, absent (not zero) when a bucket has
  none — rendered by the churn composition chart in `src/ui/metric-charts.tsx`, which is already a
  stacked share-over-time chart. Bands are ordered low→high and, per the existing "readable without
  relying on color alone" requirement, carry a pattern as well as a hue.

### D10: Everything AI is server-side; the browser is never in the loop

The provider seam is server-only, and nothing about it is reachable from the client bundle:

- **Configuration.** Every AI variable is read through `src/config/env.ts` and none is prefixed
  `NEXT_PUBLIC_`, so no key, base URL, or model id can be inlined into client JavaScript. Next.js
  only exposes `NEXT_PUBLIC_*` to the browser; the constraint is therefore enforced by naming, and
  checked by a test that asserts no AI variable carries that prefix.
- **Call sites.** `src/ai/*` is imported only by job handlers and server modules. `src/ai/provider.ts`
  carries `import 'server-only'`, which turns any accidental import from a client component into a
  build failure rather than a leaked key.
- **Surfaces.** The three insight surfaces are React Server Components rendering already-stored rows
  (D1, D9). No browser code fetches from a provider, holds a credential, or knows a provider exists.
  The `<details>` expansion is native HTML, so even the detail view ships no client JavaScript.
- **Diffs.** Patches fetched under D7 exist only inside a worker process for the life of one request.
  They are never serialized into a page, an RSC payload, or an API response.
- **Owner actions.** The complexity override is a Next.js server action; the browser sends a score
  and a pull request id, and authorization is re-checked server-side. There is no route that proxies
  arbitrary text to the provider — so no path exists for a client to spend the deployment's AI budget
  or use the tracker as an open model relay.

### D11: Dispatch is not completion — spend is charged on delivery, eligibility excludes in flight

*Added during implementation, after step 8 (task 7.4) was attempted against a real workspace on the
Anthropic provider. It produced 0 insights, 0 failures, and 380c of a 500c bound consumed, then paused
permanently. Nothing had gone wrong at the provider; the accounting was wrong.*

D1 established one asynchronous shape over two providers — *start a run, results land later* — and it
holds. What did not hold is that D8's spend and progress accounting silently assumed the **synchronous**
half of it. `startRun` returns two materially different things:

```
sync  (OpenLLM):    submit ─▶ results ─▶ return { state: 'completed', delivered: N }
batch (Anthropic):  submit ─────────────▶ return { state: 'submitted', delivered: 0 }
                          └────▶ (minutes to 24h later) collect job ─▶ results
```

Every accounting decision written against the first line is wrong on the second. Three consequences,
all observed:

1. **Duplicate dispatch.** `listEligible` selected on stored insight rows, and a row existed only on
   result. Between submit and collect, the same pull requests stayed eligible, so the next drain pass
   re-fetched their diffs and submitted a second batch for identical work.
2. **Spend charged for nothing.** Consumption was incremented immediately after `startRun`, when
   `delivered` was 0. Combined with (1), each re-pass re-charged for work already paid for and not yet
   received.
3. **Progress never chained.** The re-enqueue condition required at least one result in the current
   pass, which on the batch path is always zero, so a chunk job could never enqueue its successor.
   Progress depended entirely on the periodic sync happening to re-enqueue.

The rule, on both paths:

- **A pull request is eligible only when it has no unresolved claim.** Dispatch writes a `pending` row
  with `run_id` and `dispatched_at` (D5) in the same transaction that submits, and `listEligible`
  excludes `pending`. A claim older than `INSIGHT_RUN_TTL` is reclaimed to eligible — a batch that never
  returns must not strand its pull requests permanently, which is the failure mode D5's "degrade to
  absence" already commits to.
- **Consumption is incremented when a result is written, not when a request is sent**, and by the
  provider's reported usage where the adapter exposes it, falling back to the estimate where it does
  not. The estimate seeds the *gate*; usage settles the *ledger*. A run that is submitted and never
  collected therefore costs the ledger nothing, which is correct: it also produced nothing.
- **Progress is measured by what the pass dispatched, not by what it received.** A chunk re-enqueues
  when it dispatched a full chunk and the gate did not pause it — a condition both paths can satisfy.

**The gate itself moves to `src/ai/`**, which R6 already listed among the parts to extract and which
the implementation left in each feature. Classification carries the identical defect and a worse
variant of it — it charges the full eligible-count estimate rather than the number of requests actually
built, so a pull request dropped while assembling the chunk is billed anyway. One gate, two callers.

*Alternative rejected:* a separate `insight_runs` table keyed by `run_id`. It is the more normalized
model and would carry per-run provider metadata cleanly, but it makes the eligibility query a join
against an outer-joined table to prove absence, where a `status <> 'pending'` filter on a row that must
be consulted anyway is an index predicate. The claim belongs with the thing claimed.

*Alternative rejected:* reconciling spend by reading the batch's own usage at collect time only. It is
more accurate on the batch path but leaves the sync path — the OpenLLM default — with no ledger at all
until a batch concept it does not have. Charging per delivered result is the one rule both paths share.

### D12: Insights are generated on request, not swept — the trigger is a person, not a timer

*Added during implementation, alongside D11 and for the same reason.* D8 assumed the useful unit of
work is "every pull request without an insight," swept automatically once a workspace turns the feature
on. Attempting that against a real workspace showed the assumption is wrong on two counts: it makes the
spend bound a *backlog* budget — which a 500c bound cannot cover and which pauses the whole feature when
it runs out — and it spends on hundreds of pull requests nobody will look at to produce a glance value
for the handful someone will.

**A pull request is analyzed because someone asked for it.** Each row in the pull request list without
an insight carries an `AI Analyze` control. Clicking it does not call a model:

```
click ──▶ server action ──▶ enqueue job ──▶ return            (no model in the request path)
                                  │           row renders "pending"
                                  ▼
                           drain ──▶ diff (D7) ──▶ model ──▶ result lands ──▶ row renders the insight
```

This is D1 unchanged and restated: no AI call in a request path, no viewer waiting on a model, no
generation triggered by a page render. What changes is *selection* — which pull requests become
requests at all — not execution. The distinction matters: an on-demand **execution** surface was
correctly a non-goal, and remains one. An on-demand **selection** surface was conflated with it.

**Consequences:**

- **The automatic sweep is removed.** The workspace setting stops being a start button and becomes a
  permission gate: *insights are allowed here*. With it off, no control appears and nothing is
  enqueued. With it on, still nothing is generated until someone clicks. D8's chunk job survives as the
  mechanism a click feeds — a job may still carry several pull requests, and the spend gate, priority,
  and drain budget reasoning are unchanged — but nothing enqueues it on a timer.
- **The spend bound stops being a throughput limit and becomes a genuine ceiling.** Under a sweep the
  bound is hit in normal operation, so "paused" is the steady state and carries no signal. Under
  demand it is reached only by abnormal use, so reaching it means something and is worth surfacing.
- **The `pending` row from D11 is what makes the control idempotent.** Two clicks, or two people
  clicking the same row, produce one run: the first writes the claim, the second finds it and returns.
  Without D11 a button is a double-charge waiting for an impatient user.
- **A backlog is still reachable, deliberately.** Bulk analysis is a filter plus repeated intent, not a
  background process. This is a trade — analyzing thirty pull requests means thirty clicks — accepted
  because the alternative is what wedged the feature, and because a header-level "analyze everything
  shown" can be added later against this same server action with no schema or spec change.

*Alternative rejected:* keeping the sweep and adding the control as a queue-jump. It preserves the
spend model that failed and leaves two ways for work to be selected, each with its own idea of what the
bound means.

### D10 amended: the browser can now spend budget, within named bounds

D12 introduces a client-reachable path to provider spend, which D10 as originally written asserted did
not exist. The claim was too strong; the property it protected is real and is preserved by bounding the
path rather than forbidding it. Any workspace member who can read a repository may trigger analysis of
a pull request in it — the person reading the list is the person who wants the glance, and routing that
through an owner would defeat the feature — under four bounds:

| Bound | Effect |
| --- | --- |
| The target must be an existing pull request the caller can read | No arbitrary text reaches the provider. The tracker is not an open model relay — the *only* content that can ever be sent is a diff already in scope for that member. |
| The workspace spend gate (D11) | A click cannot exceed the bound. When it would, the action reports the pause rather than enqueuing. |
| The `pending` claim (D11) | Repeated clicks on one pull request cost once. |
| A per-member rate limit on enqueues | One member cannot loop the control to drain the period bound. |

Authorization is re-checked server-side in the action, as with the complexity override (D10). The
browser still holds no credential, knows no endpoint, and sees no provider identity: it sends a pull
request id and receives nothing but a re-rendered row.

### D13: Availability is derived from what is outstanding, not only from what has failed

*Added on 2026-08-12, when task 11.8 finally ran against a real workspace on the synchronous path.
It worked — a pull request went from Queued to a scored insight with a description, which is the
delivery 7.4, 9.9, and 10.4 never reached. What the same screen also showed was the feature
declaring itself broken while doing exactly that.*

`insightState` derived availability as `failed > 0 && insighted === 0`. `pending` was never
consulted. A workspace with one failure, no insight yet, and four analyses in flight therefore read
as `unavailable`, and the banner said *every analysis attempted so far has failed* over work that
was running and about to succeed. The state was not wrong about its two inputs; it was missing the
third, and the third is the one that says whether anything is still coming.

**Availability is a statement about the future, so it is derived from what is outstanding.**
`unavailable` requires that nothing is owed: every attempt failed *and* nothing is pending. A
workspace with work in flight is a distinct state that says so. This is the same distinction D11
drew between *dispatch* and *completion*, applied to the read side — eligibility already knew that
a claim means an answer is coming, and the availability derivation was the one place that did not.

**The wording follows the derivation rather than being fixed separately.** Task 11.6 corrected this
copy once already, and the copy was right about what it said: *the reason is on the rows that
failed*. It was attached to a state the workspace should not have been in. The settings page kept
an older wording — *the provider is not responding* — which the pull request list's own comment
already documents as a claim nothing checks. One availability value now yields one description,
consumed by the list, by settings, and by the complexity distribution, because three independent
renderings of one union is how they came to disagree.

*Alternative rejected:* leaving the derivation and softening the copy to cover both cases. A caption
that has to hedge because it cannot tell whether work is running is a caption compensating for a
missing input. The input exists — `pending` is computed two lines above.

### D14: The run TTL is a property of the dispatch kind

*Added on 2026-08-12, from the same screen.* One pull request sat at *Pending* with no control to
ask again while its neighbour completed. Its claim had been written by a run that was killed before
delivering, and `RUN_TTL_MS` is 26 hours.

That constant is correct for what it was sized against. `src/db/claim-window.ts` argues it
explicitly: reclaiming early is worse than reclaiming late, because a claim released while its run
is alive gets the same pull request dispatched and billed twice, and 26 hours clears a batch
provider's 24-hour window. The error is not the number — it is that **one constant now covers two
provider kinds that D-11-era code did not distinguish.** Since 11.2, *when a provider answers* is
part of its identity: `anthropic-batch` answers within a day, and `openai`, `anthropic`, and
`openai-compatible` answer in place, bounded by `requestTimeoutMs` × retries — roughly three
minutes, and always inside the drain pass that dispatched them.

So the horizon becomes a property of the kind that set the claim. A synchronous run's claim cannot
outlive its own pass, so it can expire in minutes without ever releasing a live run; a batch run's
claim keeps 26 hours. The safety argument is unchanged and is the reason the horizons differ rather
than being unified downward: each is sized to how long *that* kind of run can still deliver.

This matters more than a stale row looks. A claim is what makes a pull request ineligible, and
`observedStatus` renders an unexpired claim as *Pending* — which renders no control. For 26 hours a
member can neither see a result nor ask for one, on a run that died in seconds.

*Alternative rejected:* reclaiming a synchronous claim when the job holding it fails. It is more
precise and it is not sufficient — the case that produced this is a pass killed mid-flight, which
is exactly the case where no failure handler runs. The TTL is the backstop for the executor
vanishing, which is why `reclaimStaleJobs` exists one layer down for the same reason.

### D15: The description leaves the complexity cell and becomes its own column

*Added on 2026-08-12.* The complexity cell carries four things — the band chip, a one-line
description, an expandable detail, and the analyze control — and the description is the one that
does not fit. `.complexity-line` truncates it to a single 22rem line with an ellipsis, so the row
shows *"Replaces the hand-rolled OpenAI-compatible fetch a…"* and the sentence has to be expanded to
be read at all.

That truncation was right when complexity was one column of eight and the description was a hint
attached to the band. It is wrong now that the description is the part people read: a band is three
values and a glance, a description is a sentence, and putting a sentence inside a cell sized for a
chip means it can only ever be a preview of itself.

So they separate. **Complexity keeps the band chip and the expandable detail**; the detail is where
the score, the rationale, the partial-view note, and the owner override live, and those belong with
the band they qualify. **A new Insights column carries the description**, wrapped rather than
truncated, with the row growing to fit it. The `<details>` disclosure stays in Complexity rather
than moving or being duplicated — one row has one expansion, and the description being fully visible
is what removes the reason to open it.

*Alternative rejected:* keeping one column and letting the description wrap inside it. It preserves
the association between band and sentence, and it makes the widest column in the table the one whose
content is least predictable in length — the band chip ends up floating above a paragraph, and the
column min-width that `.complexity-column` sets for the analyze control fights the wrap.

### D16: Complexity over time is a trend line, over a stated denominator

*Added on 2026-08-12, resolving the open question about whether the complexity distribution belongs
on the team view, the personal view, or both.* The answer is both, but not by moving the
distribution: the share chart answers *what mix of work was this*, and it stays where it is. The
question the personal and team views ask is *is the work getting harder*, which a share chart
answers only by reading three stacked bands against each other.

So: mean complexity score per bucket, one line, on both the personal view and the team view.

**The denominator is not optional, and it is the reason this needs a decision rather than a
function.** Insights are generated on request (D12), so the analyzed set is self-selected — someone
chose those pull requests. A mean over them is a mean over a sample nobody drew randomly, and
plotted bare it reads as "the complexity of the work", which it is not. `complexitySeries` already
faced this and settled it: shares are absent, not zero, for a bucket with nothing insighted, and
`withoutInsight` is reported alongside. The trend follows the same two rules — **a bucket with no
analyzed pull request is a gap in the line, never a zero**, and every rendering states how many of
the bucket's merged pull requests the mean was computed over.

*Alternative rejected:* a scatter of one point per merged pull request at its merge time.
`mergeEventSeries` already produces exactly that shape — per pull request, on a timeline, capped and
coverage-tracked — so it was the cheaper build and the more literal reading of "complexity on the
timeline". It was not chosen: a sparse scatter over a self-selected subset invites reading density
as activity, and the denominator problem above gets harder to state, not easier, when every point is
individually visible.

*Alternative rejected:* median rather than mean. On a 1–5 ordinal over the handful of pull requests
a bucket typically carries, the median is usually an integer and the line moves in steps, which
reads as a step change in the work rather than as the resolution limit it is.

## Risks / Trade-offs

- **[R1] An OpenLLM gateway may not support `response_format: json_schema`.** → The adapter probes
  once and falls back to `{ type: 'json_object' }` with the schema rendered into the instruction
  prefix; validation is unchanged either way, since `interpretResult` already treats a non-conforming
  payload as a per-item failure rather than trusting the transport. Worst case is a higher failure
  rate, which is visible in the failed count, not silent bad data.
- **[R2] Changing the configured model silently changes results at the same version.** → Both
  version constants incorporate the resolved model id, so switching provider or model makes existing
  rows stale and eligible for re-run instead of leaving two models' output mixed under one version
  label. This means switching to OpenLLM re-runs any classification already stored — correct, and
  cheap today because none exists in production.
- **[R3] Two AI features raise per-pull-request spend, and diffs make the insight prompt far larger
  than the classification prompt.** → Off by default, per-workspace spend bound checked before each
  chunk, and the D7 byte caps bound the worst case per pull request at ~128 KB of diff. The
  owner-facing settings surface shows both features' consumption. `ESTIMATED_CENTS_PER_INSIGHT` must
  be set well above the classification estimate to reflect this. **A bound is only as good as the
  ledger it reads:** per D11 consumption counts delivered results at reported usage, because a bound
  compared against a count of requests-ever-sent multiplied by a guess is not a spend bound — it is a
  request quota wearing a currency symbol, and it will pause a workspace that has spent nothing.
- **[R4] The synchronous path costs roughly twice the batch path per token.** → Accepted: it is the
  price of the company's standard gateway. The Anthropic batch path stays available and is what a
  cost-sensitive deployment selects.
- **[R5] A model-written description is wrong or misleading on some pull requests.** → It is labelled
  as a generated summary, never as review feedback (spec: "an insight is a glance, not a review"),
  the score is owner-correctable, and no deterministic metric reads it. A wrong description is
  cosmetic by construction.
- **[R6] `src/insights/` and `src/classification/` will drift.** → Accepted, with the genuinely
  common parts (run orchestration, provider, task, result interpretation, hashing, spend gate)
  extracted into `src/ai/`. The alternative — one generic "AI feature" framework parameterised over
  two instances — is a heavier abstraction than two features justify.
- **[R7] Not storing patches makes a bulk re-run expensive.** → A prompt or model version bump
  re-fetches every diff from GitHub, spending API budget proportional to the backlog. Mitigated by
  running bulk re-runs at the lowest priority behind the `rateLimitSafetyThreshold` pause, and by
  bumping the insight version deliberately rather than incidentally. Accepted as the cost of not
  holding customer source at rest (D7).
- **[R8] Source code is transmitted to the model provider.** → The decision the user made
  deliberately; on OpenLLM the provider is company-internal infrastructure, which is what makes it
  defensible. Bounded by the D7 caps and exclusions, never persisted by us, never sent for
  classification, off by default per workspace, and the settings surface states plainly that enabling
  insights sends diffs to the configured provider. **A deployment pointing `AI_PROVIDER` at a
  third-party endpoint inherits a materially different privacy posture** — this is called out in
  `.env.example` and `docs/deploy.md` next to the variable that causes it, not buried in a design doc.
- **[R9] A diff-reading model is one prompt change away from being a code reviewer.** → The output
  schema has no field a correctness or risk claim could occupy, the instruction prefix forbids it, and
  a test asserts the description of a deliberately buggy fixture contains no such claim. The
  constraint is structural, not stylistic — but it is a constraint on *our* prompt, and it should be
  re-checked whenever that prompt changes.
- **[R10] D12 gives a browser a path to spend the deployment's AI budget**, which D10 originally
  asserted did not exist. → Bounded by the four constraints tabulated under "D10 amended": the target
  must be a pull request the caller can already read (so no arbitrary text reaches the provider), the
  workspace spend gate refuses rather than enqueues, the `pending` claim collapses repeat clicks, and a
  per-member enqueue rate limit prevents a loop from draining the period bound. The residual risk is a
  member deliberately clicking many distinct pull requests, which is bounded by the workspace bound and
  visible in consumption — the same exposure an owner already accepts by enabling the feature.
- **[R11] Demand-driven generation makes the complexity distribution a self-selected sample.** → Under
  a sweep the chart aggregated every pull request; under D12 it aggregates the ones somebody chose to
  analyze, and people click on what looks interesting. The chart therefore describes *the pull requests
  someone asked about*, not the workspace's work. D9 already reports `withoutInsight` per bucket rather
  than silently normalizing over what is present, which is what keeps this honest rather than
  misleading — but the count is now the dominant term, not a footnote, and the surface must read as
  "12 of 240 analyzed" rather than as a distribution with a caveat. **This is the one place where
  removing the sweep genuinely costs something**, and it is worth revisiting if the distribution proves
  to be the feature people want: a per-repository or per-period "analyze everything here" action would
  restore a representative sample without restoring an unbounded background sweep.

## Migration Plan

1. `src/ai/` — run orchestration, task type, both adapters, result interpretation, config block. No
   behavior change; nothing calls it yet.
2. Refactor `src/classification/provider.ts` onto the Anthropic adapter; delete the SDK import there.
   Existing classification tests must pass unchanged — they run the whole path with a fake provider
   and no network, so this step is verifiable in isolation.
3. Move classification onto `startRun`, and wire `resolveProvider()` into both handlers with `null`
   as an early return. Deployments with no AI configuration go from failing jobs to a reported
   unconfigured state. **At this point the whole seam is exercised by a feature that already has
   tests, before any insight code exists.**
4. Diff fetching: the bounded patch reader over the REST files endpoint, with its caps, exclusions,
   and truncation reporting. Testable on its own against fixtures, with no model involved.
5. Migration `0019_insights.sql`; `src/insights/`; jobs; scheduler entry.
6. `complexitySeries()` and the three UI surfaces.
7. Docs: `.env.example`, `docs/deploy.md`, `docs/architecture.md`, including the R8 note on provider
   choice and source transmission.
8. Enable on one workspace against OpenLLM, over a bounded backlog, with a spend bound set. Compare
   a sample of descriptions and scores against the pull requests by hand — checking both that the
   scores are sensible and that no description strays into review — before enabling more.

   *Attempted, failed, and the reason is why D11 and D12 exist.* Run against the Anthropic provider it
   produced 0 insights, 0 failures, and 380c of a 500c bound consumed, then paused permanently: the
   batch path charged at dispatch, re-submitted the same pull requests because nothing marked them in
   flight, and the all-or-nothing gate then refused a chunk it had headroom for. This step is retried
   after step 9, and remains the acceptance gate for the change.

9. Spend accounting, in-flight tracking, and the request-driven trigger (D11, D12): the `pending`
   status and its TTL reclaim, the shared affordable-prefix gate in `src/ai/` with usage
   reconciliation and a period reset, batch-path progress accounting, removal of the automatic sweep,
   and the per-row `AI Analyze` control with its authorization and rate limit. Classification moves
   onto the same gate. Verifiable before step 8 is retried: every part except the control is testable
   with a fake provider and no network.

**Rollback:** set `AI_PROVIDER` unset — both features report unconfigured and stop calling out, with
every deterministic surface untouched. Full removal is `DROP TABLE pr_insights,
workspace_insight_settings`, which by D5 cannot affect any other number.

## Open Questions

- ~~The per-item cost estimate for OpenLLM (`ESTIMATED_CENTS_PER_INSIGHT`) is a guess until the
  gateway's pricing and the real average diff size are known.~~ **Resolved by D11.** The estimate
  seeds the gate — what the system is willing to *start* — and reported provider usage settles the
  ledger. A wrong estimate now only makes the gate admit slightly too many or too few items per pass;
  it can no longer misreport what a workspace has spent.
- The spend period is declared per period but `spend_period_start` is never compared to now, making
  the bound effectively a lifetime bound with no reset path. Whether the period should be calendar
  monthly, a rolling 30 days, or deployment-configurable is open; D11 requires only that it reset.
- ~~Whether the complexity distribution belongs on the team view, the personal view, or both. Step 6
  builds it on the team view, where the work mix already lives; adding the personal view later needs
  no spec or schema change.~~ **Resolved by D16**, and not by moving it. The distribution stays on
  the team view; what both views gain is a different chart answering a different question — the
  share chart says what mix of work a period was, the trend says whether the work is getting harder.
- **Deferred to its own change: a deployment saying when it last executed.** Diagnosing section 12
  needed the hosting platform's logs to establish that `/api/jobs/drain` had fired once in thirty
  minutes. `vercel.json` carries no `crons` block by design (docs/deploy.md, "Driving the drain"), so
  an external trigger is required — and when it is absent the queue does not stop. `/api/jobs/nudge`
  keeps it moving, throttled to one pass a minute, for as long as somebody has a page open. A
  deployment in that state is not visibly broken but intermittently alive, which on this feature's
  surface reads like a model provider failing. The job-execution spec requires a pass that runs and
  achieves nothing to be distinguishable from one that is not running, *from its reported counts* —
  a trigger that never fires produces no counts to read. Worth fixing; it is schema plus a surface
  plus docs to report a condition whose remedy is configuring the trigger, which is why it is not
  here.
- Whether the D7 byte caps (16 KB per file, 128 KB total) are the right trade between cost and
  scoring quality. They are constants, and the `diff_truncated` rate observed in step 8 is the
  evidence for changing them.
