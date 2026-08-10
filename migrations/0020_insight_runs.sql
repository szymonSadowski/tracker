-- In-flight claims and a resettable spend period (design D11, D12).
--
-- Added after the first real run of the feature produced 0 insights, 0 failures, and 380c of a
-- 500c bound consumed. Nothing had gone wrong at the provider: a row existed only once a result
-- landed, so between submitting a batch and collecting it the same pull requests stayed eligible
-- and were submitted again, and consumption was charged at dispatch for work never delivered.
--
-- 'pending' is a *claim*, not a result: it says a run has been dispatched for this pull request.
-- It carries a NULL complexity_score, so the invariant below is unchanged — a success has a value,
-- anything else has none. `DROP TABLE pr_insights` remains the whole rollback.

ALTER TABLE pr_insights DROP CONSTRAINT IF EXISTS pr_insights_status_check;
ALTER TABLE pr_insights
  ADD CONSTRAINT pr_insights_status_check
  CHECK (status IN ('pending', 'insighted', 'failed'));

-- Which run claimed this pull request, and when. A claim older than the run TTL is reclaimed to
-- eligible: a batch that never returns must not strand its pull requests permanently.
ALTER TABLE pr_insights ADD COLUMN run_id text;
ALTER TABLE pr_insights ADD COLUMN dispatched_at timestamptz;

CREATE INDEX pr_insights_pending_idx
  ON pr_insights (workspace_id, dispatched_at)
  WHERE status = 'pending';

-- The spend period. `spend_period_start` was written and read but never compared to now, which
-- made the bound a lifetime bound with no reset path — a workspace that reached it stayed paused
-- forever. The period's *length* stays a deployment setting (AI_SPEND_PERIOD_DAYS): it is the
-- operator who knows what the provider costs, and a per-row length nothing can set would be
-- another leftover no owner could see or raise.
--
-- Rows written before this migration carry the epoch as their start, which would read as a period
-- that elapsed long ago. Normalizing them to now() starts every existing workspace on a fresh
-- period rather than silently zeroing a ledger that was still current.
UPDATE workspace_insight_settings
   SET spend_period_start = now()
 WHERE spend_period_start <= to_timestamp(0);

UPDATE workspace_classification_settings
   SET spend_period_start = now()
 WHERE spend_period_start <= to_timestamp(0);
