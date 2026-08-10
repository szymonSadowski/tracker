-- Per-pull-request insights (spec: pr-insights, design D5).
--
-- A sibling of pr_classifications, not an extension of it. Two probabilistic features in one
-- table would mean one revision bump, one spend bound, and one failure state covering two
-- independently-versioned prompts — and dropping one would take the other with it.
--
-- The dependency points one way only: an insight cannot exist without a pull request, a pull
-- request does not know it has one, and `DROP TABLE pr_insights` leaves every deterministic
-- number and every classification ratio exactly as it was. No column is added to any existing
-- table, and no diff content is stored anywhere (design D7).

CREATE TABLE pr_insights (
  workspace_id    uuid NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
  pull_request_id uuid NOT NULL REFERENCES pull_requests (id) ON DELETE CASCADE,

  -- 'failed' keeps the attempt observable while leaving the pull request without an insight: no
  -- fallback score, band, or description is ever assigned, and none is inferred from the change's
  -- size (spec: "Insight failures degrade to absence, never to a default").
  status           text NOT NULL CHECK (status IN ('insighted', 'failed')),
  complexity_score integer CHECK (complexity_score BETWEEN 1 AND 5),
  -- Derived from the score by a fixed mapping and stored, so the list filter and the distribution
  -- query stay index scans. The model never returns it (design D6).
  complexity_band  text CHECK (complexity_band IN ('low', 'medium', 'high')),
  description      text,
  score_rationale  text,
  failure_reason   text,

  -- The model saw part of the change rather than all of it: an excluded path, a binary file, or a
  -- byte cap. Surfaced, not hidden — a partial view is reported as partial (design D7).
  diff_truncated   boolean NOT NULL DEFAULT false,

  -- Hash over (title, body, commit messages, changed paths, commit oids). The oids change if and
  -- only if the diff does, which is what lets staleness be decided without fetching a diff
  -- (spec: "Staleness is determined without retrieving the diff").
  content_hash    text NOT NULL,
  insight_version text NOT NULL,

  human_corrected boolean NOT NULL DEFAULT false,
  corrected_by    uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (workspace_id, pull_request_id),
  -- The same invariant pr_classifications carries: a success has a value, a failure has none.
  CHECK ((status = 'insighted') = (complexity_score IS NOT NULL)),
  CHECK ((complexity_score IS NULL) = (complexity_band IS NULL))
);

CREATE INDEX pr_insights_band_idx ON pr_insights (workspace_id, complexity_band);
CREATE INDEX pr_insights_version_idx ON pr_insights (workspace_id, insight_version);

CREATE TABLE workspace_insight_settings (
  workspace_id         uuid PRIMARY KEY REFERENCES workspaces (id) ON DELETE CASCADE,
  -- Off by default, and more consequentially so than classification: turning this on is what
  -- starts sending diff content to the configured provider (design R8).
  enabled              boolean NOT NULL DEFAULT false,
  -- Spend bound per period, in cents. NULL means unbounded.
  spend_bound_cents    integer,
  spend_consumed_cents integer NOT NULL DEFAULT 0,
  spend_period_start   timestamptz NOT NULL DEFAULT now(),
  -- Set when a bound stopped the work. Insight generation pauses rather than failing, and owners
  -- can read why (spec: "Insight work is bounded and observable").
  paused_reason        text,
  updated_at           timestamptz NOT NULL DEFAULT now()
);
