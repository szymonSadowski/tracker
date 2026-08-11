-- In-flight claims for classification (design D11).
--
-- The same defect insights carried, and the same fix. `pr_classifications` had no notion of a run
-- in flight, so between a batch's submission and its collection the pull requests it covered
-- stayed eligible and the next scheduled run submitted them a second time. The collecting pass
-- then rebuilt its inputs from a *fresh* eligibility query, so a result whose pull request had
-- since changed was charged for and then dropped — recorded as neither classified nor failed.
--
-- 'pending' is a *claim*, not a result: it says a run has been dispatched for this pull request.
-- It carries a NULL work_type, so the invariant below is unchanged — a classified row has a work
-- type, anything else has none. `DROP TABLE pr_classifications` remains the whole rollback.

ALTER TABLE pr_classifications DROP CONSTRAINT IF EXISTS pr_classifications_status_check;
ALTER TABLE pr_classifications
  ADD CONSTRAINT pr_classifications_status_check
  CHECK (status IN ('pending', 'classified', 'failed'));

-- Which run claimed this pull request, and when. A claim older than the run TTL is reclaimed to
-- eligible: a batch that never returns must not strand its pull requests permanently.
ALTER TABLE pr_classifications ADD COLUMN run_id text;
ALTER TABLE pr_classifications ADD COLUMN dispatched_at timestamptz;

CREATE INDEX pr_classifications_pending_idx
  ON pr_classifications (workspace_id, dispatched_at)
  WHERE status = 'pending';
