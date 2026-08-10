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
- Any interactive or on-demand AI surface. A viewer never waits on a model (D1).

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
triggers generation.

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

`pr_insights` columns: `workspace_id`, `pull_request_id`, `status` (`insighted` | `failed`),
`complexity_score` (int, `CHECK BETWEEN 1 AND 5`), `complexity_band`
(`CHECK IN ('low','medium','high')`), `description`, `score_rationale`, `failure_reason`,
`diff_truncated` (bool, see D7), `content_hash`, `insight_version`, `human_corrected`,
`corrected_by`, timestamps — with `CHECK ((status = 'insighted') = (complexity_score IS NOT NULL))`
mirroring the classification table's invariant.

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
eligible work remains. Per-pull-request jobs would put 25× the row churn through a queue whose
priority ordering already exists to keep this work behind ingestion. A chunk of 25 at concurrency 4
also fits inside `JOBS_DRAIN_BUDGET_MS` on the drain deployment path, which one job per 1000 pull
requests would not.

Priority: `INSIGHT_JOB_PRIORITY = 210`, below classification's 200, which is below the file fill-in's
150. Spend is checked before the chunk starts, using classification's estimate-then-pause mechanism
(`ESTIMATED_CENTS_PER_INSIGHT`), because refusing to start is the safe direction to be wrong in.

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
  be set well above the classification estimate to reflect this.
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

**Rollback:** set `AI_PROVIDER` unset — both features report unconfigured and stop calling out, with
every deterministic surface untouched. Full removal is `DROP TABLE pr_insights,
workspace_insight_settings`, which by D5 cannot affect any other number.

## Open Questions

- The per-item cost estimate for OpenLLM (`ESTIMATED_CENTS_PER_INSIGHT`) is a guess until the
  gateway's pricing and the real average diff size are known. It only sets when the spend bound
  trips, so a wrong value pauses work early or late, and correcting it is a constant change.
- Whether the complexity distribution belongs on the team view, the personal view, or both. Step 6
  builds it on the team view, where the work mix already lives; adding the personal view later needs
  no spec or schema change.
- Whether the D7 byte caps (16 KB per file, 128 KB total) are the right trade between cost and
  scoring quality. They are constants, and the `diff_truncated` rate observed in step 8 is the
  evidence for changing them.
