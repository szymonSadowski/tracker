# Architecture

Tracker reads pull request activity from GitHub and presents throughput and latency for
engineering teams. It ingests from a GitHub App, stores what GitHub returned verbatim, derives a
deterministic per-pull-request analysis record from it, and renders team and personal views over
period-bucketed aggregates of those records.

No editor plugin, no agent, no write-back to GitHub. The one non-deterministic component is an
LLM that labels each pull request's *work type*; it is off by default and no deterministic metric
depends on it.

---

## Processes

Three processes over one Postgres database. They share the codebase and the database and talk to
each other only through the `jobs` table.

| Process | Command | Responsibility |
| --- | --- | --- |
| **web** | `npm run start` | Next.js App Router — dashboard, settings, OAuth callback, GitHub App setup callback, on-demand sync endpoints |
| **worker** | `npm run worker` | claims and executes queued jobs: ingestion, analysis, classification, insights, recompute |
| **scheduler** | `npm run scheduler` | ticks once a minute and enqueues due periodic work; never executes it |

Both the worker and the scheduler are safe to run in multiple copies. Jobs are claimed with
`FOR UPDATE SKIP LOCKED`; scheduled ticks are claimed with a row lock inside the same transaction
that advances `next_run_at`, so two schedulers cannot both fire one tick.

**Execution is one operation with two triggers.** `runDrain` (`src/jobs/drain.ts`) is the only way
jobs are executed: it reclaims abandoned jobs, fires due scheduled tasks, then claims and runs work
until its budget is spent or the queue empties. The worker process is that operation in a loop with
no budget; a timer-driven deployment calls it over HTTP with one. The two cannot drift, because
there is one implementation rather than two.

The order is fixed inside `runDrain` rather than left to callers, because two of its three steps
fail silently when skipped — an unreclaimed job wedges its subject through the dedupe key, and an
unfired tick means periodic sync never runs while the on-demand button keeps working. `Worker`
therefore offers no way to run more than one job; looping `runOnce` is how those steps go missing.

The web process never calls GitHub for data and never computes a metric from raw rows. It reads
the derived layer and asks GitHub only one question: *may this user read this repository?*

```
                    ┌──────────┐         ┌──────────────┐
    browser ───────▶│   web    │         │  scheduler   │
                    └────┬─────┘         └──────┬───────┘
                         │  enqueue             │ enqueue
                         ▼                      ▼
                    ┌───────────────────────────────────┐
                    │        jobs  (Postgres queue)     │
                    └────────────────┬──────────────────┘
                                     │ claim
                                     ▼
                              ┌─────────────┐
                              │   worker    │──────▶ GitHub API
                              └─────────────┘──────▶ Anthropic API
```

---

## The three storage layers

The central structural decision. Each layer can be rebuilt from the one above it without calling
GitHub again.

```
  ┌────────────────────────────────────────────────────────────────────┐
  │ RAW        github_raw_events                                       │
  │            verbatim provider payloads, keyed by                    │
  │            (workspace_id, entity_node_id, payload_hash)            │
  └───────────────────────────┬────────────────────────────────────────┘
                              │  npm run reprocess
                              ▼
  ┌────────────────────────────────────────────────────────────────────┐
  │ NORMALIZED pull_requests · pr_reviews · pr_commits · pr_events     │
  │            pr_files · pr_commit_files · pr_review_comments         │
  │            repository_commits · contributors · repository_coverage │
  └───────────────────────────┬────────────────────────────────────────┘
                              │  npm run recompute
                              ▼
  ┌────────────────────────────────────────────────────────────────────┐
  │ DERIVED    pr_analysis   — one row per pull request                │
  │            pr_classifications — LLM work type, versioned           │
  │            pr_insights — LLM complexity + description, versioned   │
  └───────────────────────────┬────────────────────────────────────────┘
                              │  computed on read (no cache)
                              ▼
  ┌────────────────────────────────────────────────────────────────────┐
  │ AGGREGATE  src/analysis/series.ts — period buckets × scopes        │
  └────────────────────────────────────────────────────────────────────┘
```

Why it matters in practice:

- A metric definition change is a `COMPUTED_VERSION` bump plus a recompute — no re-ingestion, no
  GitHub quota spent.
- A normalizer bug is fixable retroactively against retained payloads.
- Raw retention is therefore what bounds how far back the product can be rebuilt offline. Nothing
  is purged today; a retention policy is an open question.

---

## Data flow

### Ingestion

Four paths, one write function.

```
  connect a repo ──▶ repository.backfill        (GraphQL, BACKFILL_WINDOW_DAYS back)
  settings UI    ──▶ repository.history_sync    (GraphQL, walks backwards, HISTORY_PAGES_PER_RUN
                                                 pages per run, then re-enqueues itself)
  scheduler      ──▶ repository.incremental_sync(REST, since last success − SYNC_OVERLAP_MINUTES)
  backlog fill   ──▶ repository.file_fill_in    (file diffs / comments for older PRs)
                                    │
                                    ▼
                     src/ingest/normalize.ts  ·  persistPullRequest()
                                    │
              upsert keyed by (workspace_id, github node id)
                                    │
                                    ▼
                       normalized tables + coverage record
                                    │
                    same transaction: enqueue pull_request.analyze
```

Every path produces an identical normalized record, so replaying an overlapping window creates no
rows and changes no values. A webhook path, when it lands, becomes a fourth caller of the same
function with no new write logic.

`repository.commit_sync` ingests default-branch commits independently of pull requests, so commit
activity is a real series rather than a by-product.

### Analysis

`pull_request.analyze` loads the stored data for one pull request, computes metrics, and writes
the single `pr_analysis` row. Currently at `COMPUTED_VERSION = 2`.

```
   first_commit ──▶ ready_for_review ──▶ first_review ──▶ merged
   └── coding ─────┘└──── pickup ───────┘└─── review ────┘
   └──────────────────── cycle time ────────────────────────┘
```

Cycle time starts at the first commit and terminates at merge. It does **not** extend to deploy —
deployment and incident data are not ingested, so change failure rate and MTTR are deliberately
absent rather than approximated.

Also on the record: code churn split into **new / refactor / rework**, review depth, PR maturity,
and PR size.

An uncomputable metric is stored as absent, never as zero. A pull request with no file data is
missing from churn aggregates rather than counted as zero churn.

### The AI seam (`src/ai/`)

Both AI features run through one provider, chosen by configuration rather than by code. Nothing
above `src/ai/` names a vendor, and nothing above it knows whether the configured provider batches.

```
  feature  ──▶  startRun(task, requests, onResult)
                     │
                     ├── batch provider  ──▶ submit + enqueue collect job ──▶ results land later
                     └── sync provider   ──▶ one call per item at AI_MAX_CONCURRENCY, onResult per item
```

Four identities, one of which defers:

| `AI_PROVIDER` | adapter | answers |
|---|---|---|
| `openai` | `src/ai/sdk.ts` | inside the job |
| `anthropic` | `src/ai/sdk.ts` | inside the job |
| `openai-compatible` | `src/ai/sdk.ts` (+ `AI_BASE_URL`) | inside the job |
| `anthropic-batch` | `src/ai/anthropic.ts` | when the batch finishes |

The three synchronous ones share one adapter over the Vercel AI SDK, so adding a provider is a
factory line and a value in `AI_PROVIDER` — not another transport to write, retry, bound, and test.
Each vendor disagrees about how a constrained output is requested (OpenAI a strict `json_schema` on
the Responses call, Anthropic a tool shape, a gateway a partial imitation of either), and absorbing
that disagreement is the whole job of an adapter. One exception is ours to carry: an arbitrary
gateway is sent `response_format: {type: 'json_object'}` and no schema at all, so for that identity
the schema is rendered into the instruction block. A model asked for JSON with no shape invents one,
and the invention arrives as a non-conforming failure that reads exactly like a bad model.

`anthropic-batch` is the same vendor and model at half the token price, answering in tens of minutes
to a day. That is the right trade for a bulk classification pass and the wrong one for a member
watching a row after clicking `AI Analyze` — which is why *when it answers* is a separate identity
rather than a hidden mode.

`AI_PROVIDER` unset is the **unconfigured** state: features report themselves unconfigured, no
request is attempted, and no job fails. `AI_PROVIDER` set but incoherent throws at startup naming
the variable. See `.env.example` for the full set and for what each feature transmits.

Every model call happens inside a queued job. No page render, server action, or API route ever
waits on a model, and no AI-derived surface triggers generation — they render stored rows only.
`src/ai/provider.ts` and `src/ai/resolve.ts` carry `import 'server-only'`, so an accidental import
from a client component is a build failure rather than a leaked key. `src/ai/anthropic.ts` and
`src/ai/sdk.ts` are the only modules that import a model SDK at all, which a test asserts by
directory.

`src/ai/config.ts` is deliberately SDK-free — the settings surface reads provider state from it,
and each feature's version constant folds in the resolved model id, so changing the model makes
stored rows stale rather than mixing two models' output under one label.

### Classification (optional)

```
  workspace.classify_pull_requests ──▶ startRun ──▶ configured provider
  workspace.collect_classifications ◀───────────────┘  (batch providers only)
```

Content-hashed and version-gated, so an unchanged pull request at the current revision costs
nothing on a re-run. Spend bounds are checked *before* any request is made; exceeding one pauses
the run with a reason visible to owners rather than failing. Runs at priority 200.

Payload: titles, descriptions, commit messages, changed paths, and line counts. **No file
contents.** Owners can override a work type by hand; overrides survive bulk re-runs. With the
provider unreachable, pull requests stay unclassified and eligible for a later run — every other
metric and surface is unaffected.

### Insights (optional, off by default)

```
  member clicks AI Analyze ──▶ server action ──▶ enqueue ──▶ return  (no model in the request path)
                                                    │           row reads "queued" at once
                                                    ▼
  workspace.generate_insights ──▶ the requested PRs, up to a chunk of 25
                                    ├── claim each (run id + dispatched_at, expiring)
                                    ├── GitHub REST /pulls/{n}/files ──▶ bounded diff
                                    └── startRun ──▶ configured provider ──▶ pr_insights
                                  re-enqueues while requested work remains
```

**Insights are requested, never swept.** Nothing enqueues this job on a timer. The workspace
setting is a permission gate — *insights are allowed here* — not a start button: with it on, still
nothing is generated until a member uses the `AI Analyze` control on a pull request in the list.
Sweeping the backlog made the spend bound a backlog budget and spent on hundreds of pull requests
nobody would read to produce a glance value for the handful someone would.

Any member who can read the repository may ask, bounded four ways: the target must be a pull
request they can already read (so no caller-supplied text can reach the provider), the spend gate
refuses rather than enqueues, the in-flight claim collapses repeat clicks to one run, and a
per-member hourly rate limit stops one person draining the period bound.

A complexity score (1–5), a derived band (1–2 low, 3 medium, 4–5 high), a one-sentence description
of what the change does, and a short rationale. The band is computed on write and never returned by
the model — asking for both invites a result that says `4` and `low`.

**This is the one feature that sends source code anywhere.** Complexity is judged from the diff,
not from line counts: a 900-line generated migration is trivial and a 30-line lock-ordering change
is not. The diff is fetched at generation time, bounded (workspace churn exclusions, 50 files,
16 KB per file, 128 KB total), handed to the provider, and discarded. **No patch text is written to
the database** — `src/insights/diff.ts` returns a string and nothing persists it. When a bound
drops content, `diff_truncated` is set and the surface says the score was formed from a partial
view.

Staleness is decided without fetching a diff: the content hash covers the classification fields
plus the pull request's commit oids, which change if and only if the diff does.

**Dispatch is not completion.** `startRun` returns having *submitted* on a batch provider and
having *finished* on a synchronous one, and two rules keep the accounting honest across both. A
dispatch writes a claim in the same transaction, so eligibility excludes work already in flight and
a batch is never submitted twice. And spend is charged **when a result is written**, at the usage
the provider reports where it reports it, falling back to the per-item estimate where it does not —
the estimate seeds the gate, reported usage settles the ledger. A run that delivers nothing costs
nothing. The gate itself is `src/ai/spend.ts`, shared with classification: it takes the affordable
*prefix* of the work and pauses only when that prefix is empty, so a workspace with headroom for
twelve of twenty analyzes twelve rather than none. A spend period elapsing resets consumption and
releases a workspace the previous bound paused.

**A claim is `dispatched_at`, and it expires.** Not `status = 'pending'` — those were the same fact
only while a claim could land on nothing but an empty row, and writing one then had to blank the
score to say *pending*, so asking again destroyed the insight it was meant to replace. Resolving a
run clears the timestamp, so a row can be both delivered and claimed: an insight on screen with a
re-analysis outstanding.

**How long it is held is a property of the kind of run that set it**, stored on the claim as
`dispatch_kind`. A deferred run keeps `BATCH_RUN_TTL_MS` (26 hours — longer than a batch's advertised
24, because reclaiming early dispatches and bills the same pull request twice); a provider that
answers in place keeps `SYNC_RUN_TTL_MS` (one hour, which covers a full chunk at the transport's own
timeout and retry bounds and cannot outlive the drain pass that dispatched it). One constant for
both was correct until *when a provider answers* became part of its identity: a synchronous run
killed mid-flight then pinned its pull request at *Pending* — which renders no control — for a day.

The kind is stored rather than read from the configured provider when a claim is evaluated, because
a deployment that switches `AI_PROVIDER` while claims are outstanding would otherwise judge a live
batch claim on the synchronous horizon. A claim written before the column existed names no kind and
takes the long horizon: released late costs a wait, released early costs a duplicate dispatch.

After its horizon the run that took the claim is gone and the pull request is free. **Expiry is a
read-model rule as much as an eligibility one.**
Three places need it — eligibility, idempotency, and display — and they must agree, so the duration
and the two SQL fragments live in one module, `src/db/claim-window.ts`, imported by all three.
`src/analysis` reads them from there rather than from `src/ai/`, which it may not import at all (the
credential boundary, design D10); `src/ai/claims.ts` re-exports them. When a claim goes stale is not
provider knowledge — it is how the table stores an unresolved run.

They did not always agree, and the disagreement had a name: eligibility expired a claim while the
pull request list read the stored status raw, so an abandoned claim read `Pending` forever — and
`pending` renders no control to ask again. The row was eligible in the data and unreachable in the
UI. An expired claim now reads *absent* everywhere, on the list and in the owner's in-flight count,
and absent-and-analyzable carries the `AI Analyze` control that restarts it. A delivered status is
never rewritten by age.

**Before the claim, the queue is the record of the request.** A click enqueues and returns; the
claim is written later, by the job. Between the two — minutes, on a drain that runs on a cadence —
`pr_insights` has nothing to say about a pull request somebody just asked about, and a read model
that knows only about claims showed the row unchanged and offered the control again. So the list and
the owner's count read the queued job too: a row is *Queued* while a `workspace.generate_insights`
job names it, *Pending* once a run holds it, and the two overlap because the claim is written inside
the job. No new column and no new status — a request is acknowledged exactly as long as a job owes
an answer, so a job given up on after its final attempt takes the acknowledgement with it and the
control comes back. The predicate lives in `src/jobs/requests.ts` beside the dedupe key that makes a
second click free, for the same reason the claim window lives in one module.

An insight is a glance, not a review. The instruction block forbids correctness, quality, security,
and risk claims, line references, and suggestions; the output schema has no field such a claim
could occupy; and a test asserts it against a deliberately buggy fixture.

`pr_insights` is a sibling of `pr_classifications`, not an extension of it, joined to
`pull_requests` by key in one direction. Every read is a `LEFT JOIN` producing NULL. Dropping the
table leaves every deterministic metric and every classification ratio intact — verified directly
rather than assumed.

### Aggregation and rendering

`src/analysis/series.ts` produces metrics per period bucket (day/week/month) across four scopes:
workspace, team, repository, contributor. Every chart and tile reads from it, so two surfaces
showing the same metric cannot disagree.

Computed on read. There are no materialized rollup tables and therefore no invalidation to get
wrong. Bucketing happens in Postgres in the workspace's time zone, so bucket assignment is stable
across recomputation and independent of server locale. Percentiles (p50/p75/p90) sit alongside
means because latency distributions are skewed.

The revisit threshold is measured, not vibes: when a 90-bucket daily series exceeds ~200ms at p95,
add a `metric_rollups` cache table. `scripts/series-timings.ts` is the measurement.

Charts are server-rendered SVG in `src/ui/charts.tsx` — no charting library, no client bundle.
Each carries a visually-hidden value table, distinguishes series by pattern as well as colour,
renders absent buckets as gaps and uncovered buckets as a labelled hatch, and drills through by
linking into the filtered pull request list.

---

## Module map

| Path | Role |
| --- | --- |
| `app/` | Next.js App Router — pages, server actions, API routes |
| `src/config/env.ts` | every environment read, once, at startup |
| `src/db/` | driver abstraction, `pg` pool, migrations, workspace scope, the AI run-claim window |
| `src/github/` | App auth, REST + GraphQL clients, rate-limit accounting |
| `src/installations/` | GitHub App installation lifecycle, repository reconciliation |
| `src/ingest/` | backfill, history, incremental, file fill-in, commits, scheduled fan-out, normalizer, reprocess |
| `src/analysis/` | metrics, churn, benchmarks, aggregation, series, settings |
| `src/ai/` | provider selection, run orchestration, both adapters, result interpretation, hashing, the shared spend ledger and run claims |
| `src/classification/` | prompt, model, store, run orchestration (task and validator included) |
| `src/insights/` | prompt, model, bounded diff reader, store, run orchestration |
| `src/jobs/` | queue, one-job execution, the drain operation, scheduler, handler registry, entrypoints |
| `src/repositories/`, `src/teams/`, `src/workspaces/`, `src/auth/` | stores, the sync lifecycle state machines, and access control |
| `src/ui/` | server-rendered components, the plot frame and charts, formatting, surface query state |
| `src/surfaces/` | what the pages and server actions decide: AI actions, row state, comparison scope |
| `migrations/` | ordered SQL, applied once each, recorded in `schema_migrations` |
| `scripts/` | migrate, reset, reprocess, recompute, rollout-check, series-timings |

### Surfaces

```
/                                  landing
/signin                            GitHub OAuth
/dashboard                         workspace picker
/w/[workspaceId]                   team view
/w/[workspaceId]/me                personal view
/w/[workspaceId]/people/[id]       one contributor's own values
/w/[workspaceId]/pulls             pull request list (drill-through target)
/w/[workspaceId]/teams             team membership
/w/[workspaceId]/settings          sync now, history sync, metric + AI settings (provider state,
                                   insight enable (a permission gate, not a start button),
                                   spend bound and consumption, both features' counts)
```

---

## The job queue

A database-backed queue in the `jobs` table. Analysis is enqueued in the same transaction as the
data that justifies it, so no job can be lost between a commit and an enqueue.

Claimed by `ORDER BY priority ASC, run_after ASC, created_at ASC` — lower number runs first.

| Priority | Job |
| --- | --- |
| 10 | `repository.incremental_sync` when a member pressed Sync recent |
| 80 | `pull_request.analyze` |
| 100 (default) | `repository.backfill`, scheduled `repository.incremental_sync`, `repository.history_sync`, `installation.reconcile_repositories`, `workspace.schedule_syncs`, `workspace.recompute_analysis`, `repository.reprocess` |
| 120 | `repository.commit_sync` |
| 150 | `repository.file_fill_in` |
| 200 | `workspace.classify_pull_requests`, `workspace.collect_classifications` |
| 210 | `workspace.generate_insights`, `workspace.collect_insights` |

So a member waiting on a button outranks everything, analysis of what just arrived comes next,
and backfilling the past never delays either. Classification and then insights run last by
construction; insight diff fetching also pauses below `RATE_LIMIT_SAFETY_THRESHOLD`, so it can
never consume the API budget ingestion needs. Insight jobs exist only because a member asked for
one, so this row of the table is empty on a workspace nobody has clicked in.

Failure handling distinguishes two kinds. A `RetryableError` backs off and retries to
`max_attempts`. A `PermanentError` fails the job outright. Credentials GitHub rejects are neither
— they mark the *installation* `needs_attention` so its owners can reconnect, and stop scheduling
work that can only fail. Stale locks are reclaimed, so a worker killed mid-job releases it.

---

## Invariants

These hold everywhere and are enforced structurally, not by convention.

**Multi-tenancy is checked, not remembered.** Every workspace-scoped table carries `workspace_id`,
and every read goes through a `WorkspaceScope`. Statements name the scope with a `:workspace`
marker; a statement touching a scoped table without one is rejected before it reaches the
database. A test asserts the scoped-table list matches the columns actually in the schema, so a
new table cannot silently escape enforcement. `users`, `sessions`, `schema_migrations`, and
`benchmark_thresholds` are deliberately global.

**Access mirrors GitHub.** Sign-in is GitHub OAuth. You see a repository's data here only if
GitHub says you can read it there, checked with the user's own token and cached for
`PERMISSION_CACHE_SECONDS`. Every failure — not a member, no such workspace, repository not
visible — surfaces the same error and renders as 404, so the product cannot be used to discover
what exists.

**Coverage is recorded, not assumed.** Each repository records how far back each data class
(`pull_requests`, `file_diffs`, `default_branch_commits`) reaches. Classes move at different
speeds, so a surface can distinguish "no pull requests in that period" from "never synced that far
back" — per class. Charts render uncovered buckets distinctly rather than as zero.

**No cross-person ranking.** Team aggregates and self views only. A test asserts no exported
aggregation function accepts or produces a contributor ordering, at any scope. See
`docs/dignity-review.md`.

**Sessions are unforgeable from a database copy.** The cookie carries a random token; only its
hash is stored. Sessions expire on inactivity, refreshed on use.

**The dependency surface is small on purpose.** Runtime: `next`, `react`, `react-dom`, `pg`, and
`@anthropic-ai/sdk` (worker only). No ORM, no CSS framework, no charting library, no HTTP client.

---

## Rate limits and quota

`src/github/rate-limit.ts` accounts for remaining API points. Below
`RATE_LIMIT_SAFETY_THRESHOLD`, non-urgent work pauses rather than failing — a history sync goes
`paused` and clears itself when the limit resets; `failed` does not clear itself. File-level diff
ingestion is materially more expensive per pull request than the PR record itself, which is why it
runs as a low-priority backwards fill-in rather than in one pass.

---

## Testing

`npm test` runs against embedded Postgres (`@electric-sql/pglite`), so no service is required. Set
`TEST_DATABASE_URL` to run the same suite against a real server; one test needing several
simultaneous connections runs only in that mode.

Tests mirror the module layout, plus `tests/surfaces/` for rendered output and `tests/e2e/`.

---

## Extension seams

Where the next layers attach without restructuring anything:

| Want | Attach at |
| --- | --- |
| Webhooks instead of polling | a fourth caller of `persistPullRequest`; `GITHUB_WEBHOOK_SECRET` is already reserved |
| A serverless deployment | `runDrain` behind a timer; see `docs/deploy.md` Path C |
| DORA deploy metrics | a new ingestion path + data class; cycle time's merge terminator becomes a deploy terminator |
| Materialized rollups | behind `series.ts`, once the measured p95 threshold is crossed |
| A new metric | `src/analysis/metrics.ts`, bump `COMPUTED_VERSION`, recompute |
| A new derived LLM field | its own columns on the generated half of `pr_analysis`, which analysis never touches |

---

## See also

- `docs/deploy.md` — deployment paths, environment, migrations, health checks
- `docs/github-app.md` — registering the App and its permissions
- `docs/metrics.md` — metric definitions
- `docs/runbook.md` — rerun a sync, recompute analysis, reconnect an installation
- `docs/dignity-review.md` — how each surface is held to the no-ranking constraint
- `openspec/specs/` — the eight capability specs
- `openspec/changes/archive/` — proposals, designs, and the decisions behind them
