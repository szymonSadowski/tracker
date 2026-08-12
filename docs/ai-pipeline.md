# The insight pipeline

How a pull request gets a complexity score and a description, end to end.

This is one of two AI features. The other is **work classification**, which labels a pull request's
work type from its title, paths, and commit messages, runs on a schedule, and never sees source
code. This document is about **insights**: complexity and description, generated from the diff,
only when a person asks.

Both run through the same provider seam (`src/ai/`) and the same spend ledger. Neither is required
— with no provider configured the application runs, every deterministic metric is unaffected, and
the complexity column reads as unavailable.

---

## The shape in one line

> A member clicks **AI Analyze** → a job is queued → a worker claims the pull request, fetches a
> bounded diff, asks the model for a score, a description, and a rationale → the result is stored
> and the row renders it.

Nothing about that is automatic. **A pull request is analyzed because someone asked for it.**

## Why it is request-driven

Insights were originally swept: every pull request without one, once a workspace turned the feature
on. That was wrong on two counts, and both were observed rather than predicted.

A sweep makes the spend bound a *backlog* budget. A workspace with 500 unanalyzed pull requests and
a 500-cent bound exhausts the bound on the backlog and then pauses the whole feature — including for
the pull request someone is actually looking at. And it spends on hundreds of rows nobody will open
to produce a glance value for the handful someone will.

So the trigger is a person. The consequence to keep in mind everywhere downstream: **the analyzed
set is self-selected.** Any chart computed over it describes the pull requests someone chose to
analyze, not the work. Every surface that aggregates insights has to state its denominator, and the
ones that do not are bugs.

---

## Stage 1 — The request

`src/insights/request.ts`, reached from a server action on the pull request list.

Five checks, in this order, before anything is queued:

| Check | On failure |
| --- | --- |
| A provider is configured | `unconfigured` — no control is offered in the first place |
| No claim is already held on this pull request | `in_flight` — two clicks cost once |
| The workspace spend bound has room | `over_bound`, with the reason recorded on the workspace |
| Insights are enabled for the workspace | `off` |
| This member is under their hourly request rate | `rate_limited` |

Then one row in `jobs`: type `workspace.generate_insights`, payload naming the pull request,
priority 210, deduped on `insightRequestKey(workspaceId, pullRequestId)`.

**No model is called here. No diff is fetched here.** The action returns immediately and the row
re-renders as *Queued*.

Authorization is the caller's, established before this module is reached — only the request context
can answer "may this person read that repository". A request naming a pull request the member cannot
read is refused server-side regardless of what the browser sent.

## Stage 2 — The queue

The job waits until a worker claims it. What moves the queue depends on the deployment:

- A **resident worker** (`npm run worker`) — claims continuously.
- A **drain endpoint** (`/api/jobs/drain`) — one bounded pass per call, driven by an external cron.
  Vercel deployments use this; see [deploy.md](deploy.md) "Driving the drain".
- A **nudge** (`/api/jobs/nudge`) — a signed-in member loading a page triggers a pass, throttled to
  one a minute across all instances.

The nudge is a floor, not a substitute. **A deployment whose periodic trigger is not configured
still appears to work** — it moves whenever somebody has a page open — which is a slow, confusing
failure and looks, on this surface, like a model provider problem. If insights sit at *Queued*,
check the trigger before suspecting the provider.

## Stage 3 — The claim

`generateInsights` in `src/insights/service.ts` takes up to `INSIGHT_BATCH_SIZE` (25) of the pull
requests that were asked about — usually one — and **writes a claim before calling the provider**.

A claim is `dispatched_at` on the `pr_insights` row. It does three jobs at once:

- **Idempotency.** A claimed pull request is not eligible, so nothing dispatches it twice.
- **Spend safety.** Two passes cannot bill the same diff.
- **Display.** The row reads *Pending* rather than offering a control that would cost again.

A claim expires after a TTL and the pull request becomes eligible again, so a run that dies does not
strand its subject permanently. **The TTL is a property of the kind of run that set it**, recorded
on the claim: one hour for a provider that answers in place, 26 hours for one that batches. A
synchronous run cannot outlive the pass that dispatched it, so a killed one frees its pull request
in an hour instead of a day — and while it is held the row reads *Pending*, which offers no control.

Note the ordering deliberately: *Queued* means the request is in the queue, *Pending* means a run
holds it. The wait between them is minutes, not milliseconds, which is why they are different
words.

## Stage 4 — The diff

`src/insights/diff.ts` reads the pull request's patch from the GitHub REST API, bounded:

| Bound | Value |
| --- | --- |
| Files | 50 |
| Bytes per file | 16 KB |
| Bytes total | 128 KB |

Whatever the bounds drop is recorded as `diff_truncated`, and every surface that shows such an
insight says it was formed from part of the change. A truncated view is disclosed, never silently
scored as if complete.

**The diff exists only for the life of the call.** It is read, handed to the provider, and dropped.
Nothing writes it anywhere — this is the one part of the system that sends source code outside it,
and turning insights on discloses that explicitly.

## Stage 5 — The model

One request per pull request, through `src/ai/`:

- **System block** — a byte-stable instruction prefix, identical across every request for the
  feature, so it caches.
- **User block** — title, description, commit messages, changed paths, and the bounded diff.
- **Output shape** — a JSON Schema: `{ complexity: 1-5, description: string, rationale: string }`,
  `additionalProperties: false`.

Four provider identities, differing in vendor *and in when they answer*:

| `AI_PROVIDER` | Answers |
| --- | --- |
| `openai`, `anthropic` | in place, seconds |
| `openai-compatible` | in place, via any OpenAI-wire gateway |
| `anthropic-batch` | later — up to 24h, at roughly half price |

*When a provider answers is part of its identity, not a hidden mode.* A member watching a row is
waiting on it, so a synchronous identity is the right default; the batch path exists for work nobody
is watching.

One wrinkle worth knowing: an arbitrary gateway is sent `response_format: {type: 'json_object'}` and
the schema is **dropped** — the SDK will not assume a gateway implements strict schemas. So for
`openai-compatible` the schema is rendered into the instruction block instead. First-party providers
take it natively. Without that, a model asked for JSON with no shape invents one, and it arrives
looking exactly like a bad model.

**The model returns only the score. The band is derived here:**

```
1, 2 → low        3 → medium        4, 5 → high
```

Asking the model for both invites a result that says `4` and `low`, which is a contradiction with no
correct resolution.

## Stage 6 — The result

Each result is written the moment it lands, so a crash mid-chunk loses only what had not finished.

- A **conforming result** is stored: score, derived band, description, rationale, and the revision
  that produced it.
- A **non-conforming result** is a failure for that pull request. It is never coerced into a score.
- A **failure** stores its reason on the row, in words built from the error's *kind* — never from a
  provider's response body, which can echo the request and therefore the diff.

**Spend is charged when a result lands, not when a request is sent**, at the provider's reported
usage where it gives one and an estimate where it does not. A run that is dispatched and never
delivers costs the ledger nothing, which is correct: it produced nothing.

Failures degrade to absence. There is no default score, and no deterministic metric changes either
way.

## Stage 7 — The row

`complexityDisplay` (`src/surfaces/pull-request-row.ts`) decides which of four states a row is in.
The state is decided there rather than in a template, so every surface agrees:

| State | Meaning | Control |
| --- | --- | --- |
| **Queued** | Requested; no run holds it yet | none — an answer is coming |
| **Pending** | A run holds it | none |
| **Not available** | Nothing outstanding, no insight | **AI Analyze** |
| **band + description** | Stored insight | **Re-analyze** |

A failed row is *Not available* carrying its reason, expandable, with the control to try again — the
one path forward is not hidden behind the failure it exists to retry.

Two rows never offer the control: one already being re-analyzed (it would pay twice), and one whose
score a workspace owner has corrected by hand. **A human correction is a decision, not an estimate**,
and no run overwrites it.

---

## Versioning

Every insight stores the revision that produced it: `{prompt version}:{model}` — e.g.
`v1:claude-sonnet-5`. Both halves matter. Changing the model without changing the label would leave
two models' output under one name; the prompt version is bumped whenever the instruction block or
the band mapping changes.

## Configuration

| Variable | Effect |
| --- | --- |
| `AI_PROVIDER` | Identity, per the table above. **Unset is a supported state**, not a broken one |
| `AI_API_KEY`, `AI_MODEL` | Credential and model; `AI_INSIGHTS_MODEL` overrides per feature |
| `AI_BASE_URL` | Required for `openai-compatible` only |
| `AI_INSIGHT_SPEND_BOUND_CENTS` | Per workspace per period; reaching it pauses rather than fails |
| `AI_SPEND_PERIOD_DAYS` | The period that bound applies to |
| `AI_INSIGHT_REQUESTS_PER_MEMBER_PER_HOUR` | One member cannot loop the control to drain the bound |
| `AI_REQUEST_TIMEOUT_MS`, `AI_MAX_CONCURRENCY` | Transport bounds |

Insights are also **off per workspace by default**, independently of configuration. A configured
provider permits generation; a workspace owner turning insights on permits it there. Turning it on
is a permission, not a start button — nothing is generated until someone asks.

## Where things go wrong

| Symptom | Look at |
| --- | --- |
| Rows stuck at **Queued** | The queue is not being drained. Check the periodic trigger before the provider |
| Rows stuck at **Pending** | A run claimed it and died. The claim clears on its TTL — an hour on a synchronous provider, 26 on a batch one |
| A row says **Not available** with a reason | The stored `failure_reason` — that is the actual answer |
| Everything fails | Provider identity, key, and model. `openai-compatible` also needs `AI_BASE_URL` |
| Settings says **unavailable** | Every attempt failed *and* nothing is outstanding. With work in flight it says so instead; the per-row `failure_reason` is the answer either way |
| Complexity missing from a chart | Expected. Analysis is requested, not swept — check the denominator the chart reports |

## Invariants

Worth stating plainly, because most of the design follows from them:

1. **No deterministic metric depends on an insight.** Cycle time, throughput, and size are computed
   without them and are identical whether the feature is on, off, or failing.
2. **Absence is never zero.** A pull request without an insight is excluded from a distribution, not
   counted as low. A bucket with nothing analyzed has no value, not a zero.
3. **The browser holds no credential and knows no provider.** It sends a pull request id and
   receives a re-rendered row.
4. **Diffs are sent, never stored.**
5. **A failure is a failure.** Nothing is coerced into a score to fill a column.

---

## See also

- [architecture.md](architecture.md) — processes, the job queue, and where this sits
- [deploy.md](deploy.md) — driving the drain, which is what makes any of this run
- `openspec/changes/add-pr-insights/design.md` — the decisions behind each stage above, with the
  observations that produced them
