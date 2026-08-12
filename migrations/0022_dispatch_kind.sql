-- How long a claim may be held is a property of the kind of run that set it (design D14).
--
-- `RUN_TTL_MS` was 26 hours: sized to clear an Anthropic Message Batch's 24-hour window, because
-- releasing a claim while its run is still alive gets the same pull request dispatched and billed
-- twice. That number is still correct for what it was sized against. What changed is that it stopped
-- being the only kind of run there is — since the four provider identities landed, `openai`,
-- `anthropic`, and `openai-compatible` all answer inside the pass that dispatched them, and a
-- synchronous run killed mid-flight pinned its pull requests at *Pending* for a day. *Pending*
-- renders no analyze control, so for that day a member could neither see a result nor ask for one.
--
-- The kind is stored per claim rather than read from the configured provider when a claim is
-- evaluated. Reading it is cheaper and needs no migration, and it is wrong across exactly the change
-- the four identities made ordinary: a deployment that switches `AI_PROVIDER` while claims are
-- outstanding would evaluate a live batch claim on the synchronous horizon and hand the same pull
-- request to a second run. The horizon has to describe the run that exists, not the configuration
-- that happens to be current.
--
-- It also keeps the comparison in SQL the read surfaces can already use: `src/db/claim-window.ts`
-- sits outside `src/ai/` precisely so `src/analysis` can import it without crossing the credential
-- boundary, and a column is readable there where a provider lookup is not.

ALTER TABLE pr_insights ADD COLUMN dispatch_kind text;
ALTER TABLE pr_classifications ADD COLUMN dispatch_kind text;

ALTER TABLE pr_insights
  ADD CONSTRAINT pr_insights_dispatch_kind_check
  CHECK (dispatch_kind IS NULL OR dispatch_kind IN ('sync', 'batch'));

ALTER TABLE pr_classifications
  ADD CONSTRAINT pr_classifications_dispatch_kind_check
  CHECK (dispatch_kind IS NULL OR dispatch_kind IN ('sync', 'batch'));

-- Rows claimed before this migration name no kind, and NULL is read as the *long* horizon rather
-- than backfilled to a guess. A claim wrongly given the short horizon can be released while its run
-- is alive, which costs a duplicate dispatch; one wrongly given the long horizon is only released
-- later than it might have been. The asymmetry decides it.
--
-- `DROP TABLE pr_insights` remains the whole rollback for insights, and dropping this column is the
-- whole rollback for classification.
