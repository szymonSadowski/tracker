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
- [ ] 7.4 Enable insights on one workspace against OpenLLM over a bounded backlog with a spend bound
      set, then hand-check a sample against the pull requests — that scores are sensible, that no
      description strays into review, and what the `diff_truncated` rate is — before enabling more
      (design migration step 8)
