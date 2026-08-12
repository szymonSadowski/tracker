## Why

The product already asks a language model what a pull request was *for* (`work-classification`), but
nothing tells a viewer what a pull request actually **is** — how involved it was, and what it did in a
sentence. Scanning the pull request list today means reading titles and guessing from line counts;
"+800 / −40" is not the same claim as "hard change". A short model-written description and a
complexity read give the list a glance value that no deterministic counter can produce.

Second, the model provider is currently not configured at all. `AnthropicClassificationProvider` is
constructed with no arguments and depends on the SDK finding an implicit key; there is no entry in
`src/config/env.ts` or `.env.example`, and no way to point the system at the OpenAI-compatible
OpenLLM gateway the company standardises on. Classification is effectively dark in every
deployment. Adding a second AI feature on top of an unconfigured, single-vendor provider path is the
wrong order — the provider seam comes first.

## What Changes

- **A configurable model provider.** Provider identity, base URL, API key, and model become explicit
  configuration. OpenLLM (OpenAI-compatible `/chat/completions`) is the default target; Anthropic
  remains selectable for local testing and is the only path that uses Message Batches. With no
  provider configured, every AI feature reports itself as unconfigured rather than failing.
- **All AI work is asynchronous and server-side.** Every model call happens in a queued background
  job. No page render, server action, or API route ever waits on a model, and no provider credential,
  endpoint, or model id is reachable from the browser.
- **Insights are generated when someone asks for them.** Each pull request without an insight carries
  an `AI Analyze` control; clicking it enqueues a job and returns immediately, and the row reads
  *pending* until the result lands. There is no background sweep over the backlog — a workspace's
  setting permits insights rather than starting them. Any member who can read the repository may
  trigger analysis of a pull request in it, bounded by the workspace spend bound, made idempotent by
  the in-flight claim, and rate limited per member. This keeps spend proportional to attention instead
  of to backlog size. **Analysis can be asked for again** on a pull request that already carries an
  insight — a bad or stale result is recoverable without an owner editing a score by hand — under the
  same bound, collapse, and rate limit, and the existing insight stays visible until a new result
  replaces it. A human-corrected score is never re-analyzed.
- **Per-pull-request insights.** A new AI pass produces, for each pull request, a complexity score
  (1–5), a complexity band (low / medium / high), a one-sentence description of what the change does,
  and a short rationale for the score. It is a glance, not a review: it never comments on
  correctness, quality, or risk.
- **Complexity is judged from the diff, not from line counts.** Size is not complexity — a large
  generated migration is trivial and a small concurrency fix is not. This means insight generation
  fetches the pull request's diff and sends it to the provider. **BREAKING** relative to the current
  `work-classification` privacy posture: source code now leaves the system for one feature. It is
  bounded (excluded paths, file and byte caps), never persisted by us, never included in a
  classification request, off by default per workspace, and disclosed where an owner enables it.
- **Insights on three dashboard surfaces.** A complexity chip and truncated description on each pull
  request list row; the full description and score rationale in per-pull-request detail; and a
  complexity distribution over time alongside the existing work-mix ratios.
- **Insights are versioned, content-addressed, bounded, and degrade to absence** — the same
  guarantees `work-classification` already holds, for the same reason: nothing probabilistic may
  move a deterministic metric. Insight data lives in its own table, joined to pull requests by key,
  and every surface reading it tolerates an empty join: **the product works identically with AI
  turned off, unconfigured, or its tables dropped.**
- **Classification runs through the shared provider** instead of instantiating Anthropic directly.
  Its taxonomy, storage, thresholds, and ratios are unchanged, and it continues to send no source
  code.

Not in scope: line-level or file-level review, correctness or risk judgments, any suggestion to
change code, storing diffs, any surface where a viewer *waits* on a model, and any use of insight
output as an input to a deterministic metric. Requesting that a pull request be analyzed is in scope;
watching one be analyzed is not.

## Capabilities

### New Capabilities

- `ai-provider`: Selecting and configuring the model provider that every AI feature runs through —
  provider identity, credentials, model, the unconfigured state, the guarantee that all AI work is
  asynchronous and server-side, and the boundary that keeps provider choice invisible to the features
  above it.
- `pr-insights`: The per-pull-request complexity assessment and description — its output shape, the
  diff content it reads and the bounds on it, versioning and re-run rules, spend and rate bounds,
  correction, disclosure, and the rule that its results never alter a deterministic metric.

### Modified Capabilities

- `work-classification`: Classification obtains its provider from the shared configured provider
  rather than being bound to one vendor, and gains "no provider is configured" as a named, visible
  state distinct from "the provider is unavailable".
- `analytics-dashboard`: Three new presentation requirements — complexity on pull request list rows,
  the description and rationale in pull request detail, and complexity distribution as a chart —
  plus, from section 12, the state this feature is actually in when it is configured, on, and not
  yet succeeding, which was unspecified and so was worded differently on every surface that showed
  it — and, from section 13, the insight description as a column of its own rather than a truncated
  line inside the complexity cell, and complexity as a trend over time on the personal and team
  views alongside the distribution already there.

## Impact

- **Code**: new `src/ai/` (provider selection, asynchronous run orchestration, OpenAI-compatible and
  Anthropic adapters, shared request/response contract); new `src/insights/` (model, prompt, service,
  store, bounded diff reader) mirroring `src/classification/`; `src/classification/provider.ts`
  refactored onto the shared adapter; `src/jobs/handlers/index.ts` and `src/jobs/types.ts` gain
  insight jobs; `src/analysis/series.ts` gains a complexity distribution series;
  `app/w/[workspaceId]/pulls/page.tsx`, `src/ui/metric-charts.tsx`, and the workspace settings page
  gain surfaces.
- **GitHub API**: insight generation adds REST calls to `/repos/{o}/{r}/pulls/{n}/files` for diff
  content — the endpoint `src/github/rest.ts` already uses for file enumeration. It respects the
  existing rate limit safety threshold and pauses rather than competing with ingestion.
- **Database**: one migration adding `pr_insights` and `workspace_insight_settings`, mirroring the
  `pr_classifications` shape and joined to `pull_requests` by key, plus a follow-on migration adding
  the `pending` status, `run_id`, and `dispatched_at` to `pr_insights` and a spend period reset to
  `workspace_insight_settings`. No existing table is altered, and no diff content is stored.
- **Configuration**: new `AI_PROVIDER`, `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL` (and the classification
  and insight model overrides) in `src/config/env.ts` and `.env.example`; none prefixed
  `NEXT_PUBLIC_`; `docs/deploy.md` and `docs/architecture.md` updated, including what pointing the
  provider at a third-party endpoint implies now that diffs are transmitted.
- **Dependencies**: none added. The OpenAI-compatible adapter is a `fetch` call; `@anthropic-ai/sdk`
  stays for the batch path.
- **Cost**: a second per-pull-request model call, with a substantially larger prompt than
  classification's because it carries diff content. Bounded per workspace by the same spend mechanism
  classification uses, capped per pull request, and off by default.
