## 1. The provider seam (`src/ai/`)

- [x] 1.1 Add the `ai` config block to `src/config/env.ts`: `AI_PROVIDER`, `AI_BASE_URL`,
      `AI_API_KEY`, `AI_MODEL`, `AI_CLASSIFICATION_MODEL`, `AI_INSIGHTS_MODEL`,
      `AI_REQUEST_TIMEOUT_MS`, `AI_MAX_CONCURRENCY`, `AI_MAX_RETRIES` (design D4), plus an
      `aiDefaults()` export matching the `syncDefaults()`/`jobDefaults()` pattern. No variable may be
      prefixed `NEXT_PUBLIC_` (design D10)
- [x] 1.2 Create `src/ai/provider.ts` with `import 'server-only'`: the provider interface, `AiTask`,
      `AiRequest`, `AiOutcome` (design D2, D10)
- [x] 1.3 Move `interpretResult` out of `src/classification/provider.ts` into `src/ai/result.ts`,
      generalised over a caller-supplied validator; it must still treat an out-of-set value, a
      malformed payload, and a missing field as failures and never coerce
- [x] 1.4 Create `src/ai/anthropic.ts`: the batch adapter, lifted from the current
      `AnthropicClassificationProvider` — `messages.batches` create/retrieve/results, `AiTask` mapped
      to `output_config.format.json_schema`, `cache_control` breakpoint on the system block
- [x] 1.5 Create `src/ai/openai-compatible.ts`: the sync adapter — `fetch` to
      `${baseUrl}/chat/completions`, `response_format: json_schema` (strict), `AbortSignal.timeout`,
      bounded retry with jittered backoff on 429/5xx, bounded concurrency, per-item results keyed by
      the request's `customId` (design D3)
- [x] 1.6 Implement the `json_object` fallback in the OpenAI-compatible adapter for gateways that
      reject `json_schema`, rendering the schema into the instruction prefix (design R1)
- [x] 1.7 Create `src/ai/run.ts`: `startRun(db, workspaceId, spec)` — the one place the batch/sync
      difference lives. Batch providers submit and enqueue a poll job; sync providers enqueue chunk
      jobs that call `onResult` per item as it lands. Returns once the work is *scheduled*, never
      awaiting a model (design D1)
- [x] 1.8 Create `src/ai/resolve.ts`: `resolveProvider(feature)` returning `AiProvider | null` —
      `null` when `AI_PROVIDER` is unset, throwing at startup when it is set but incoherent
      (unknown identity, missing key, `openai-compatible` without a base URL) (design D4)
- [x] 1.9 Create `src/ai/hash.ts`: content hashing over an explicit field list, replacing the fixed
      hash in `src/classification/model.ts` (design D7)
- [x] 1.10 Tests: provider resolution across configured/unset/incoherent configuration; adapter
      request-shape mapping for both providers against a stubbed transport; retry, timeout, and
      non-conforming-response handling; `startRun` returning before any result exists on both
      provider kinds; a chunk job crash mid-run losing no already-written result; assert no
      credential appears in any logged failure
- [x] 1.11 Test the server-side boundary: assert no AI config variable is `NEXT_PUBLIC_`-prefixed and
      that `src/ai/*` is imported only from server modules and job handlers (design D10)

## 2. Classification onto the shared seam

- [x] 2.1 Rewrite `src/classification/provider.ts` as a thin `AiTask` definition over `src/ai/`,
      removing the `@anthropic-ai/sdk` import; keep `INSTRUCTION_PREFIX` and `WORK_TYPE_SCHEMA`
      byte-identical, and keep the payload free of diff content (spec: pr-insights "Classification
      remains free of source code")
- [x] 2.2 Make `CLASSIFICATION_MODEL` in `src/classification/model.ts` the Anthropic default rather
      than the source of truth, and fold the resolved model id into `CLASSIFICATION_VERSION`
      (design R2)
- [x] 2.3 Move `src/classification/service.ts` onto `startRun`, deleting its provider-kind knowledge:
      the service supplies task, requests, and an `onResult` writer, and no longer distinguishes
      submit-then-collect from inline work (design D1)
- [x] 2.4 Replace both `new AnthropicClassificationProvider()` constructions in
      `src/jobs/handlers/index.ts` with `resolveProvider('classification')`, returning early with a
      logged `unconfigured` reason when it is `null` — never throwing
- [x] 2.5 Extend `loadClassificationSettings`/`store.ts` state reporting to distinguish
      unconfigured, unavailable, and disabled (spec: work-classification MODIFIED)
- [x] 2.6 Verify `tests/classification/classification.test.ts` passes unchanged, then add cases for
      the sync provider path and the unconfigured early return. **This is the checkpoint: the whole
      seam is exercised by a feature with existing tests before any insight code exists**

## 3. Reading diffs, bounded (`src/insights/diff.ts`)

- [x] 3.1 Add `patch` to the REST file mapping in `src/github/rest.ts` / `src/ingest/rest-map.ts`,
      leaving the existing enumeration behavior untouched
- [x] 3.2 Write the bounded patch reader: fetch a pull request's files, drop paths matching the
      workspace's `churnExclusionPatterns`, drop files with no patch (binary, oversized), then apply
      the caps — 50 files, 16 KB per file, 128 KB total — returning the payload plus a `truncated`
      flag when anything was dropped by a cap (design D7)
- [x] 3.3 Route the reader's calls through the existing GitHub client so they observe
      `rateLimitSafetyThreshold`, pausing insight generation rather than competing with ingestion
- [x] 3.4 Tests against fixtures: exclusion patterns applied; binary and patch-less files skipped
      without failing; each cap triggering `truncated`; a pull request within every bound reporting
      `truncated: false`; assert the reader returns content and that **nothing writes it to the
      database**

## 4. Insight storage

- [x] 4.1 Write `migrations/0019_insights.sql`: `pr_insights` (score 1–5 check, band check,
      description, rationale, failure reason, `diff_truncated`, content hash, version,
      human_corrected, corrected_by, timestamps, `CHECK ((status = 'insighted') = (complexity_score
      IS NOT NULL))`, `PRIMARY KEY (workspace_id, pull_request_id)`, FK to `pull_requests`
      `ON DELETE CASCADE`) and `workspace_insight_settings` (enabled default false, spend bound,
      consumed, period start, paused reason). No column is added to any existing table (design D5)
- [x] 4.2 Create `src/insights/model.ts`: the 1–5 score, the closed band set, `bandForScore`
      (1–2 low, 3 medium, 4–5 high), `InsightInput`, the content hash over the classification fields
      plus the pull request's commit oids, and `INSIGHT_VERSION` (design D6, D7)
- [x] 4.3 Create `src/insights/prompt.ts`: byte-stable instruction prefix that asks only what the
      change does and how involved it was — explicitly no correctness, quality, security, or risk
      claims, no line references, no suggestions — plus the JSON schema (whose fields leave no room
      for such a claim) and the per-pull-request content builder carrying the bounded diff
- [x] 4.4 Create `src/insights/store.ts`: `listEligible` (no insight, or stale hash, or stale
      version, excluding human-corrected), `recordInsight`, `loadInsightSettings`,
      `saveInsightSettings`, `overrideComplexity`, and the insighted/pending/failed counts
- [x] 4.5 Tests: band mapping at every score; hash sensitivity to commit oids and insensitivity to
      unrelated fields; **eligibility decided without fetching a diff** (spec: "Staleness is
      determined without retrieving the diff"); eligibility across unchanged, edited, re-pushed,
      version-bumped, and human-corrected pull requests

## 5. Insight generation

- [x] 5.1 Create `src/insights/service.ts`: chunk of `INSIGHT_BATCH_SIZE` (25), diff read per item,
      spend estimate checked before the chunk starts with pause-not-fail on the bound, results
      written per item through `startRun`'s `onResult`, re-enqueue while eligible work remains
      (design D8)
- [x] 5.2 Add `workspace.generate_insights` to `src/jobs/types.ts` and `src/jobs/handlers/index.ts`
      at `INSIGHT_JOB_PRIORITY = 210`, with `resolveProvider` → `null` as a logged early return
- [x] 5.3 Enqueue insight generation from `workspace.schedule_syncs`, after classification, so it
      never precedes ingestion
- [x] 5.4 Tests: a run over a fake provider end to end; an out-of-range score, an empty description,
      and a malformed payload each recorded as failures with no value written; an unfetchable diff
      leaving the pull request eligible with no score inferred from its size; a spend bound pausing
      rather than failing; a stale result for a since-corrected pull request dropped
- [x] 5.5 Test the review boundary: a deliberately buggy fixture produces a description that
      describes the change and makes no correctness, quality, security, or risk claim (design R9)
- [x] 5.6 Test the isolation guarantee directly: assert every deterministic metric and every
      classification ratio is byte-identical before insights, after insights, after a re-run that
      changes a score, and after `pr_insights` is emptied — and that every insight-reading query is a
      `LEFT JOIN` that tolerates the empty table (spec: "Insights never alter a deterministic
      metric"; design D5)

## 6. Dashboard surfaces

- [x] 6.1 Add `complexitySeries()` to `src/analysis/series.ts`, modelled on the work-mix query:
      band counts per bucket, `withoutInsight` count reported, absent rather than zero when a bucket
      has none
- [x] 6.2 Extend `listPullRequests` in `src/analysis/aggregate.ts` with the insight `LEFT JOIN` and a
      `complexity` band filter that excludes rather than defaults pull requests without an insight
- [x] 6.3 Add the band chip and truncated description to the row in
      `app/w/[workspaceId]/pulls/page.tsx`, rendering `UNAVAILABLE` when absent and *pending* when
      eligible but not yet processed, plus the `complexity` search param alongside the existing
      filters. Rendering triggers no generation (spec: ai-provider "All AI work is asynchronous")
- [x] 6.4 Add the `<details>` expansion carrying full description, score, rationale, the
      human-corrected marker, and the partial-view notice when `diff_truncated` (design D9)
- [x] 6.5 Add the complexity distribution chart to `src/ui/metric-charts.tsx` using the churn
      composition shape, bands ordered low→high, distinguishable by pattern as well as hue, with the
      without-insight count shown alongside
- [x] 6.6 Add the workspace settings surface: insights on/off, spend bound, consumption, paused
      reason, current revision, the insighted/pending/failed counts, and the
      unconfigured-vs-unavailable-vs-off distinction for both AI features
- [x] 6.7 State plainly at the enable control that turning insights on sends diff content to the
      configured provider, naming the provider (spec: "Enabling insights discloses that diffs are
      sent to the provider")
- [x] 6.8 Add the owner-only complexity override as a server action, rejecting non-owners
      server-side, marking the insight human-corrected, and recomputing the derived band
- [x] 6.9 Surface tests in `tests/surfaces/`: list row with an insight, without one, and pending; the
      band filter; distribution with a partially and a fully uninsighted bucket; the drill-through
      from a band; the truncation notice; the off / unconfigured / unavailable copy; the disclosure
      copy at the enable control; a non-owner override rejected

## 7. Documentation and rollout

- [x] 7.1 Add every `AI_*` variable to `.env.example` with the unset-means-unconfigured note, an
      OpenLLM example alongside an Anthropic one, and the warning that pointing the provider at a
      third-party endpoint means sending diff content there (design R8)
- [x] 7.2 Update `docs/architecture.md` with the provider seam, the asynchronous run model, and the
      insights module; update `docs/deploy.md` with provider configuration, the spend bound, and the
      source-transmission note
- [x] 7.3 Run `npm run lint`, `npm run typecheck`, and `npm test`
- [ ] 7.4 Enable insights on one workspace over a bounded backlog with a spend bound set, then
      hand-check a sample against the pull requests — that scores are sensible, that no description
      strays into review, and what the `diff_truncated` rate is — before enabling more (design
      migration step 8). **Attempted and failed** — 0 insights, 0 failures, 380c of a 500c bound
      consumed, then paused permanently. Blocked on section 8, which exists because of it; retry
      after 8.13. **Provider amended from OpenLLM to Anthropic**: the deployment runs
      `AI_PROVIDER=anthropic` on `claude-sonnet-5`, so this verifies the *batch* path — the harder of
      the two, the one section 8 was written for, and the one that has never delivered a result.
      OpenLLM remains the proposal's default target; verifying it is not part of this change

## 8. Spend accounting, in-flight tracking, and the request-driven trigger

*Added after 7.4 failed. Root cause: spend and progress were accounted at dispatch, which is
completion only on the synchronous provider (design D11); and sweeping the backlog was the wrong unit
of work (design D12).*

- [x] 8.1 Migration `0020_insight_runs.sql`: add `pending` to the `pr_insights` status check, add
      `run_id` and `dispatched_at`, add the spend period columns needed for a reset. Confirm the
      existing `CHECK ((status = 'insighted') = (complexity_score IS NOT NULL))` still holds for a
      pending row, and that `DROP TABLE` remains the whole rollback (design D5)
- [x] 8.2 Extract the spend gate to `src/ai/spend.ts` as design R6 already specified: takes eligible
      count, estimate, consumed, and bound; returns the affordable prefix length; pauses only when
      that prefix is empty (design D8 as amended)
- [x] 8.3 Charge on delivery, not dispatch: increment consumption where a result is written, and
      remove the post-`startRun` increment from both `src/insights/service.ts` and
      `src/classification/service.ts`
- [x] 8.4 Report provider usage from both adapters where available, and reconcile recorded spend
      against it, falling back to the estimate only where the provider reports none (design D11)
- [x] 8.5 Reset consumption when a spend period elapses — `spend_period_start` is currently written
      and read but never compared to now, making the bound a lifetime bound with no reset path
- [x] 8.6 Write the `pending` claim with `run_id` and `dispatched_at` in the transaction that
      dispatches, exclude pending rows from `listEligible`, and reclaim a claim older than
      `INSIGHT_RUN_TTL` back to eligible
- [x] 8.7 Fix batch-path progress accounting: the re-enqueue condition currently requires a delivered
      result in the current pass, which on a batch provider is always zero, so a chunk can never
      enqueue its successor. Measure progress by what the pass dispatched
- [x] 8.8 Fix `writer` silently dropping results whose pull request is no longer in the eligible map
      — a paid-for result must be stored or recorded as failed, never discarded
- [x] 8.9 Remove the automatic sweep: the scheduler no longer enqueues `workspace.generate_insights`,
      and the workspace toggle becomes a permission gate rather than a start button (design D12).
      Revises 5.6 and 6.6
- [x] 8.10 Add the analyze server action: re-check read access server-side, refuse when insights are
      off or unconfigured, refuse when the spend bound leaves no room and say so, collapse a request
      for a pull request already in flight, and rate limit per member (design D10 as amended)
- [x] 8.11 Add the per-row `AI Analyze` control to `app/w/[workspaceId]/pulls/page.tsx`, shown only on
      entries with no insight and none in flight, absent when insights are off or unconfigured, with
      the row reading pending after activation. Revises 6.3
- [x] 8.12 Restate the complexity distribution as a sample: show how many of each bucket's merged pull
      requests the shares are computed over, and do not present the shares as describing the bucket as
      a whole when few are analyzed (design R11). Revises 6.5
- [x] 8.13 Move classification onto the shared gate, fixing the worse variant it carries — it charges
      the full eligible-count estimate rather than the number of requests actually built, so a pull
      request dropped while assembling a chunk is billed anyway
- [x] 8.14 Tests: affordable-prefix gate at a partial bound; spend unchanged by a dispatch that never
      delivers; spend reconciled against reported usage; period reset unpausing a bounded workspace;
      a pending row excluded from eligibility and reclaimed after its TTL; a batch chunk enqueueing
      its successor; a result for a no-longer-eligible pull request still stored; the action refused
      for a non-reader, when off, when unconfigured, when over bound, and when rate limited; a second
      request for an in-flight pull request costing nothing; and the settings toggle enqueueing
      nothing on its own
- [x] 8.15 Update `docs/architecture.md` and `docs/deploy.md`: insights are requested rather than
      swept, what the spend bound now means, and that members can trigger spend within the bounds
      tabulated under design D10 as amended

## 9. The stale claim, the cramped cell, and asking again

*Added after 8 shipped and the list was looked at. Root cause of the first three: 8.6 gave a claim a
TTL and taught **eligibility** to expire it, but the **read model** never learned the same rule. So a
claim the failed 7.4 run abandoned still reads `Pending` on the pull request list, and `pending`
renders no `AI Analyze` control — the row is eligible in the data and unreachable in the UI. Pending
forever is not a stuck job; it is one definition of "in flight" living in two places.*

- [x] 9.1 Apply the claim TTL in the list read model: `listPullRequests` in
      `src/analysis/aggregate.ts` selects `i.status AS insight_status` raw, while `listEligible` and
      `isClaimed` both expire a claim older than `RUN_TTL_MS`. Reuse `unclaimedClause`/`reclaimBefore`
      rather than writing the comparison a third time, so an expired claim reads *absent* and carries
      the control that restarts it (spec: "A dispatched run never delivers a result" as amended).
      **Done via a new `src/db/claim-window.ts`**: `src/analysis` must not import `src/ai/*` (the
      credential boundary from 1.11, which caught the first attempt), and *when a claim goes stale* is
      not provider knowledge — it is how the table stores an unresolved run. `src/ai/claims.ts`
      re-exports it, so nothing above changed
- [x] 9.2 Same rule for the counts an owner reads: `insightState` in `src/insights/store.ts` counted
      `status = 'pending'` raw, so an abandoned claim inflated the in-flight number on the settings
      surface. `complexitySeries` checked and needs no change — it counts only `insighted` and lets
      everything else fall into `withoutInsight`, so an expired claim was already reported honestly
- [x] 9.3 Clear the residue the failed 7.4 run left: the rows still claimed by a run that ended before
      section 8 existed. Reclaim-on-read from 9.1 covers them without a migration — confirmed by test
      rather than assumed, so no migration was written. That those particular rows are gone is
      observable only against the deployment, and is part of 9.9
- [x] 9.4 Fix the complexity cell (revises 6.3, 8.11): when a row was *absent* and analyzable it
      rendered a `<details>`/`Not available` summary **and** the button side by side, wrapping into two
      cramped lines. Absent-and-analyzable is now the button alone — the control *is* the state, and
      says it more directly than the words next to it. The disclosure survives only where it carries
      something: a failure reason to expand, or no control to offer
- [x] 9.5 Give the complexity column the width its contents need so the control does not wrap, and
      check the three states line up on one row at the list's normal widths
- [x] 9.6 Let an insight be asked for again: drop the "no insight yet" precondition from the control,
      keep the spend gate, in-flight collapse, and per-member rate limit unchanged, and keep
      human-corrected rows out of it (spec: "An insight can be asked for again"). The staleness test
      now applies only to a pass that selects work for *itself*: naming a pull request is the decision
      that it is worth analyzing, and answering "unchanged, so no" refused the likeliest reason to
      click — a result that came back wrong on content that is perfectly current. Requirement
      "Insights are versioned and content-addressed" amended to say so
- [x] 9.7 Make a repeat request non-destructive: the existing insight stays visible while the new run
      is outstanding, and a failed or undelivered re-run leaves the old value rather than degrading
      the row to absence. **The fix is that a claim is now `dispatched_at`, not `status = 'pending'`**
      — those were the same fact only while a claim could land on nothing but an empty row, and
      writing one had to blank the score to say "pending". Migration `0021_reanalysis.sql` re-points
      the partial index at the predicate `unclaimedClause` actually asks about; `releaseRun` gives up
      the claim on a delivered row instead of deleting it; `recordInsight` keeps a previous success
      when a replacement fails, recording the failure reason alongside it
- [x] 9.8 Tests. For 9.1–9.3: an expired claim reading absent and analyzable on the list and absent
      from the owner's in-flight count; a claim within its TTL still reading pending; a *delivered*
      status never rewritten by age. For 9.6–9.7: a re-request dispatching on a current insight,
      collapsing while one is outstanding, and refused for a corrected row; the previous insight
      surviving both a failed replacement and one that never delivers; the replacement landing when
      it succeeds. **Left open deliberately**: the absent-and-analyzable cell rendering one control
      and no `Not available` summary needs `ComplexityCell` extracted from the page before anything
      can render it — the surface tests reach `complexityDisplay` and stop there, so the JSX itself
      is currently covered only by reading it
- [ ] 9.9 Retry 7.4 — this is what 7.4 was blocked on. Reset the spend period, confirm the residue
      from 9.3 is gone, request analysis on a handful of pull requests by hand, and check that a
      result actually lands before enabling more. **Not yet verified end to end**: every dispatch on
      record so far has delivered nothing, and 9.1–9.3 explain why that was *invisible*, not why it
      happened. **Dispatch now confirmed** (2026-08-11 09:20Z): `eligible:1 requested:1 dispatched:1
      insighted:0 failed:0 dropped:0`, batch `msgbatch_01RMTrJgnvN3QsnSj286488r`, `pausedReason:null`
      — so the spend gate, the 9.1–9.3 reclaim, and the claim write all work, and `insighted:0` is
      correct at dispatch on a batch provider. What remains unobserved is **delivery**: whether
      `workspace.collect_ai_run` retrieves the batch and writes a result. Three forced drain passes
      (09:25, 09:26, 09:33Z) ran without a confirmed `run collected` log. **Not a code defect so far
      but a cadence one**: the collect job re-enqueues at +5 min while `.github/workflows/drain.yml`
      actually delivers every 45–85 min (observed), which `docs/deploy.md:574` already warns is
      inadequate as a sole driver. Blocked on a 1-minute drain driver plus one human read of the
      resulting row
- [x] 9.10 Update `docs/architecture.md`: a claim has a TTL, and expiry is a read-model rule as much as
      an eligibility one

## 10. The uncollected batch and the invisible request

*Added after 9.9 was attempted against the Anthropic batch path on 2026-08-11. Dispatch works —
`dispatched:1`, batch `msgbatch_01RMTrJgnvN3QsnSj286488r`, spend gate and claim both correct. Two
things after it do not. Root cause of both is the section 9 shape repeated: a fact that exists in one
place and not in the other that needs it.*

- [x] 10.1 **A poll chain collapses into its own first poll.** `enqueueCollect` keyed the collect job
      `feature:token` — constant for the life of the chain. A poll that finds the batch unfinished
      enqueues its successor *while itself in state `running`*, and `ON CONFLICT (workspace_id,
      dedupe_key) WHERE state IN ('pending','running') DO NOTHING` (`src/jobs/queue.ts:84`) then
      collapses the successor into its own parent. The job finished cleanly and was marked
      `succeeded`; the batch was never polled again. Confirmed in production: the collect job for
      `msgbatch_01RMTrJgnvN3QsnSj286488r` ran once at 09:20:24 — one second after submission, when no
      batch is ever ready — `attempts: 1`, `last_error: null`, `state: succeeded`. **This is the same
      hazard `src/insights/service.ts:337` names and dodges for its own successor**, unguarded one
      module over. It affects *both* features — the `classification:msgbatch_*` collect rows carry the
      identical signature — so no batch this deployment ever submitted, for either feature, was
      collected. It predates section 8: it is the real reason 7.4 saw "0 insights, 0 failures", and
      why classification has looked unconfigured. Fixed by keying each poll (`feature:token:poll`),
      carrying `poll` in the payload; the key still collapses two workers racing the same poll. Not a
      cadence problem — the first two hypotheses (drain cadence, then a swallowed *initial* enqueue)
      were both wrong, and only the jobs table distinguished them
- [x] 10.2 **A request is invisible until dispatch.** `requestInsightAction` enqueues a job and calls
      `revalidatePath`, but writes nothing to `pr_insights` — the `pending` claim is written later by
      `claimInsights` when `workspace.generate_insights` runs. So the re-render after a click finds no
      insight row and correctly renders the `AI Analyze` control again. The member sees no
      acknowledgement, and only a much later refresh shows *Pending*. Spec 8.11 says "the row reading
      pending after activation"; activation does not produce pending, dispatch does. Decide where the
      requested state lives — a claim written at request time, a read model that can see a queued job,
      or an explicit *requested* state distinct from *pending* — rather than adding client-side
      optimism over a row that is genuinely unchanged. Revises 8.11.
      **Decided: the read model sees the queued job** (`src/jobs/requests.ts`, the predicate beside
      the dedupe key that already makes a second click free). A claim written at request time was
      rejected because `listEligible` excludes claimed rows — the job the click enqueues would then
      find nothing to do — and a fourth stored state was rejected because it needs its own expiry
      rule to be kept in step with the claim's TTL, which is the section 9 bug re-introduced one
      table over. The queue already *is* the record of a request: `requestInsight` reads it that way
      to rate-limit a member, and a job that is given up on takes the acknowledgement with it, so the
      control comes back with no second rule to write. `listPullRequests` and `insightState` both
      read it, the cell says *Queued* before dispatch and *Pending* after — different facts from
      different tables, and the two overlap because the claim is written inside the job
- [x] 10.3a Regression test for 10.1: a poll enqueued by a *running* poll extends the chain, and two
      workers racing the same poll still collapse to one job. The parent comes from `startRun` rather
      than a hard-coded key — a fixture that supplies the key cannot show a bug that *is* the key
      matching. **Verified by reverting the fix**: fails on the old key, passes on the new one. The
      existing test at `tests/ai/provider.test.ts` asserted only `collectRun`'s `{pending: true}`
      return value and never that a successor job existed, which is exactly how this shipped —
      reporting that more work is owed is not the same as scheduling it
- [x] 10.3b Test for 10.2: a request rendering as acknowledged before any job has run; a second
      request while one is outstanding still collapsing. Both in `tests/insights/request.test.ts`,
      against `listPullRequests` and `complexityDisplay` rather than the enqueue's return value —
      what shipped broken was the *render*, and a test that asserts `{status: 'queued'}` passes on
      the bug. Two more cover the hand-offs the choice of read model makes: the acknowledgement
      surviving dispatch (claim written, job left the queue) and lapsing when a job is given up on
- [ ] 10.4 Retry 9.9 once 10.1 and 10.2 land — the hand-check of a delivered insight is still what
      7.4 and 9.9 have never reached

## 11. Answering inside the job

*Added on 2026-08-12, after 10.1 and 10.2 shipped and the list still showed no complexity on any
row. Both fixes were real and neither was the last one: with the poll chain repaired and the request
visible, a click on `AI_PROVIDER=anthropic` still submits a batch and waits for a poll chain driven
by a drain the deployment runs every 45–85 minutes. Nothing was broken — the shape was wrong. A
member watching a row is latency-sensitive, which is the one assumption the batch adapter was
written against ("both AI features are entirely latency-insensitive", `src/ai/anthropic.ts`), and
that assumption stopped being true when D12 made insights a thing people ask for.*

- [x] 11.1 Add the Vercel AI SDK (`ai`, `@ai-sdk/openai`, `@ai-sdk/anthropic`,
      `@ai-sdk/openai-compatible`) and `src/ai/sdk.ts`: one synchronous adapter over
      `generateObject`, implementing the existing seam unchanged — `run` returns `undefined`, no
      `resume`, one `AiOutcome` per item through `onItem` as it lands
- [x] 11.2 Four provider identities: `openai`, `anthropic`, `openai-compatible` through the SDK, and
      `anthropic-batch` for the existing batch adapter. *When it answers* is part of the identity
      rather than a hidden mode — half price and a day of latency is a choice a deployment makes on
      purpose. `AI_PROVIDER=anthropic` therefore changes meaning: same vendor and model, answering in
      place. Spec "The model provider is selected by configuration" amended
- [x] 11.3 Render the schema into the instruction block on `openai-compatible` (design R1, kept).
      **Found by probing the wire rather than by reading**: the SDK sends an arbitrary gateway
      `response_format: {type: 'json_object'}` and *drops the schema entirely* — it will not assume a
      gateway implements strict schemas. A model asked for JSON with no shape invents one, which
      arrives as a non-conforming failure per item and reads exactly like a bad model. First-party
      providers take the schema natively (OpenAI a strict `json_schema` on the Responses call), and
      a test now asserts each half
- [x] 11.4 Delete `src/ai/openai-compatible.ts`. Its retry, timeout, bounded concurrency, usage
      reporting, and credential-free failure reasons are all in the new adapter; keeping a
      hand-rolled second transport for the same job is the duplication the seam exists to avoid.
      **Behaviour dropped deliberately**: the runtime `json_schema` → `json_object` downgrade on
      first rejection. The schema now travels in the prompt for that identity from the first request,
      so there is nothing to downgrade
- [x] 11.5 Tests: each synchronous identity resolving to one adapter with no code change; the two
      Anthropic identities differing only in when they answer; the schema reaching the model both
      ways; retry bounded and then given up per item; a timeout as a per-item failure; a
      non-conforming response failed rather than coerced; a 401 whose body echoes the key never
      putting it in a reason; concurrency capped; reported usage carried to the ledger
- [x] 11.6 Correct the "unavailable" notice on the pull request list and the complexity chart. It
      claimed *the model provider is not responding* — which nothing checked; the state is "every
      attempt so far failed" — and promised *insights will resume on a later run*, which has been
      false since 8.9 removed the sweep. It now says what the state is and that the reason is on the
      rows that failed
- [x] 11.7 Update `.env.example`, `docs/architecture.md`, and `docs/deploy.md`: the four identities,
      which answer in place, and why a synchronous one is the default advice
- [x] 11.8 Point the deployment at a synchronous provider, click `AI Analyze` on one pull request,
      and read the result — this is 7.4, 9.9, and 10.4, and it is the thing that had never been
      observed. **Observed on 2026-08-12**: #26 went from *Queued* to a `high` band with a
      description, on `claude-sonnet-5` answering in place. The shape 11.1–11.5 changed was the last
      structural thing wrong. Everything section 12 covers was found on this screen, while it worked

## 12. What the working screen showed

*Added on 2026-08-12, from 11.8. The delivery succeeded and the surface reporting it was wrong in
three independent ways, none of which a passing pipeline hides — one of them is only visible while
the pipeline works, because it is the claim that the pipeline does not.*

- [x] 12.1 Derive insight availability from what is outstanding, not only from what has failed
      (design D13). `insightState` reads `failed > 0 && insighted === 0` and never consults
      `pending`, two lines above it — so one failure over four analyses in flight declared total
      failure while those four were running. `unavailable` now requires that nothing is owed;
      work in flight is its own state
- [x] 12.2 The same correction in `classification/store.ts`'s `availabilityOf`, which carries the
      identical shape. Not a sweep for consistency: the two features report side by side in
      settings, and fixing one leaves the pair contradicting each other on the same page
- [x] 12.3 Delete the provider-liveness wording from workspace settings — *"Configured and on, but
      the provider is not responding"* — which `pulls/page.tsx` already documents as a claim nothing
      checks. **The scope-down was reversed**: this was to be the one string, with consolidation
      left for whoever next touched those surfaces. But 12.4 asks for a test that the description
      has one source, and the spec requires that the same state be described identically on the
      list, in settings, and on the chart — neither is satisfiable while three surfaces each word
      the union. `src/surfaces/ai-availability.ts` now holds one derivation and one description per
      state per feature, and all three render what it returns
- [x] 12.4 Tests for 12.1–12.3: a workspace with failures *and* pending reporting as outstanding
      rather than unavailable; the same workspace with nothing pending reporting as unavailable;
      both features agreeing; the availability description having one source. The regression to
      guard is a boolean pair that was never wrong about its own inputs, so a test that fixes
      `pending: 0` passes on the bug — vary `pending`, and assert against the rendered surface
- [x] 12.5 Make the run TTL a property of the dispatch kind (design D14). `RUN_TTL_MS` splits into
      `BATCH_RUN_TTL_MS` (26 hours, unchanged) and `SYNC_RUN_TTL_MS` (one hour). **One hour rather
      than the three minutes D14 estimates**: that figure is per *item*, and a claim covers a whole
      chunk — 25 requests, four at a time, each allowed a 60s timeout across four attempts, is about
      half an hour at the transport's own bounds, and a shorter horizon would release a live run.
      It is also longer than the 300s after which a vanished worker's job is re-run, so the re-run
      still finds the claim rather than dispatching alongside it. `reclaimBefore` returns both
      horizons and `unclaimedClause`/`observedStatus`/`claimCutoff` take them; the callers are
      `src/ai/claims.ts`, `insights/store.ts`, `classification/store.ts`, and `analysis/aggregate.ts`
- [x] 12.6 Decide, with 12.5, whether the dispatch kind is stored per claim or read from the
      configured provider at claim-evaluation time. **Settled: stored**, migration
      `0022_dispatch_kind.sql`. Two reasons, and the first is decisive — reading it judges a live
      batch claim on the synchronous horizon the moment a deployment switches `AI_PROVIDER` with
      claims outstanding, which dispatches and bills the same pull request twice, breaking the one
      property 12.7 exists to protect. The second: `src/analysis` must not import `src/ai/*`, so a
      column is readable where a provider lookup is not. A pre-existing claim names no kind and is
      read on the long horizon
- [x] 12.7 Tests for 12.5: a synchronous claim abandoned and reclaimed on the short horizon, with
      the row returning to *awaiting a request* and offering the control; a batch claim of the same
      age still held; neither horizon releasing a claim whose run can still deliver. The last is the
      property `claim-window.ts` was written to protect and the one a shortened TTL could break
- [ ] 12.8 Read the stored `failure_reason` on the one failed row. Everything above is present
      whatever it says, which is why it is last and not first — but if it names a systematic
      provider or configuration fault, that is its own change

## 13. Reading the insight, and complexity over time

*Added on 2026-08-12, from the same working screen as section 12. Once a row finally carried a real
description, the description could not be read: it is a sentence rendered inside a cell sized for a
chip. And with the pipeline delivering, the question the charts do not answer became the obvious
one — the distribution says what mix of work a period was, and nobody was asking that.*

- [x] 13.1 Split the description out of the complexity cell into its own **Insights** column (design
      D15). Complexity keeps the band chip and the `<details>` expansion — score, rationale,
      partial-view note, owner override, analyze control — because those qualify the band. One
      expansion per row; the disclosure does not move and is not duplicated
- [x] 13.2 Wrap the description instead of truncating it, and let the row grow. `.complexity-line`
      is deleted; `.insight-description` wraps and the row grows to contain it. Top alignment needed
      no change — `th, td` already carry `vertical-align: top`, so a tall row was never going to
      centre its neighbours
- [x] 13.3 Re-check `.complexity-column`'s `min-width: 9rem`. Kept: the description was never what
      set it — "AI Analyze" on one line is — and the cell now holds less than the 9rem was sized
      for. `.insights-column` takes `min-width: 16rem; width: 28%` so the sentence gets a real share
      rather than whatever the other seven leave
- [x] 13.4 Tests for 13.1–13.3: a long description present in full on the row rather than requiring
      the expansion; the band and the description in different columns; the three non-insight states
      (queued, pending, absent-with-control) still rendering correctly now that the cell holds less.
      **This also closes 9.8's open note**: both cells moved out of the page into
      `src/ui/insight-cells.tsx`, taking their server actions as props, so the markup itself is
      rendered rather than the page source matched against a regular expression
- [x] 13.5 Add a complexity trend series: mean complexity score per bucket over merged pull
      requests, modelled on `complexitySeries` (design D16). **A bucket with nothing analyzed has no
      mean** — absent, matching how that function already returns `shares: null` rather than zeros —
      and the count it was computed over travels with each bucket, as `withoutInsight` already does
- [x] 13.6 Render it on the team view and the personal view, stating the denominator beneath it the
      way the distribution already does. This resolves the open question about which view the
      complexity charts belong on: both, and by adding a chart rather than moving one — the
      distribution stays exactly where it is
- [x] 13.7 Tests for 13.5–13.6: a bucket with no analyzed pull request absent from the series and
      drawn as a gap rather than a fall to zero; the denominator present on both views; the mean
      matching a hand-computed value over a known fixture. The gap-not-zero case is the one that
      silently reads as "easy work this week" if it regresses
- [x] 13.8 Write `docs/ai-pipeline.md`: how a complexity insight is actually produced, end to end —
      the request that starts it (D12), the claim that makes it idempotent (D11), the diff fetched
      and never stored (D7), the provider identities and which answer in place (11.2), the schema
      constraint (R1), the band derived rather than returned (D6), the ledger charged on delivery
      (D11), and what each state on the row means. The reasoning is spread across a dozen design
      decisions and section headings in this change; there is no single place to read it, which is
      most of why section 12's three defects took a log dump to tell apart

*Not in this change: recording and surfacing when execution last ran. The diagnosis above needed
the hosting platform's logs to establish that `/api/jobs/drain` had fired once in thirty minutes,
and a deployment with no periodic trigger stays intermittently alive on request-driven nudges
rather than failing visibly — which reads, on this feature's surface, like a provider failing. That
is worth making visible, and it is schema plus a surface plus docs to report a condition whose fix
is configuring the trigger. Deferred to its own change; see Open Questions in design.md.*
