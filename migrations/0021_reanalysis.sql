-- A claim is `dispatched_at`, not `status = 'pending'` (design D11, D12).
--
-- Those were the same fact while a claim could only ever land on a row with nothing in it. Once a
-- pull request that already has an insight can be asked about again, they come apart: such a row is
-- `insighted` and claimed at the same time, and it must stay `insighted` — writing the claim used
-- to set `status = 'pending'` and clear the score, which destroyed the insight before the model was
-- called, so a run that then failed left the pull request with neither the new answer nor the old.
--
-- Only the index changes here. The columns already exist, the status check already allows all three
-- values, and `CHECK ((status = 'insighted') = (complexity_score IS NOT NULL))` is satisfied
-- throughout: a claim over an insight preserves both halves of it together.
--
-- `DROP TABLE pr_insights` remains the whole rollback.

-- Was partial on `status = 'pending'`, which no longer selects every claim: a re-analysis claim
-- sits on a row still reading `insighted` and would not be indexed by it. The predicate now matches
-- what `unclaimedClause` actually asks about.
DROP INDEX IF EXISTS pr_insights_pending_idx;

CREATE INDEX pr_insights_claimed_idx
  ON pr_insights (workspace_id, dispatched_at)
  WHERE dispatched_at IS NOT NULL;
