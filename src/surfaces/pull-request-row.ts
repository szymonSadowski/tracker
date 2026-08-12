/**
 * What one pull request row says about its insight (design D1, D9, D12).
 *
 * Three states that are not the same thing and must not be shown the same way: *pending* means an
 * answer is owed for this row — asked for and queued, or dispatched — *unavailable* means nobody
 * has asked, and a band means there is an insight. Which of the three a row is in comes from the
 * row; whether asking is possible at all comes from the workspace.
 *
 * This is a function of stored values and nothing else — which is the point. The rule it carries,
 * *"the control appears only where there is something to ask for, and rendering it starts
 * nothing"*, used to be an expression inside a JSX ternary, and the only way to check it was to
 * read the page source and match a regular expression against it.
 */
import type { PullRequestListItem } from '../analysis/aggregate';

export type ComplexityDisplay =
  /**
   * Somebody asked and no answer has landed. Not a backlog position: this row was named.
   *
   * `stage` says how far it has got, because the two halves of the wait are answerable from
   * different tables and mean different things: *requested* is a job in the queue, *dispatched* is
   * a model holding the change. A member who has just clicked is told so either way — the gap
   * between the two is where the click used to vanish (task 10.2).
   */
  | { kind: 'pending'; canAnalyze: false; stage: 'requested' | 'dispatched' }
  /** Nobody has asked, or the last attempt failed. Under a request-driven trigger this is the
   *  ordinary case, not a queue that is behind. */
  | { kind: 'absent'; canAnalyze: boolean; failureReason: string | null }
  | {
      kind: 'insight';
      /** True where it can be asked for again: permitted, not corrected, and nothing in flight. */
      canAnalyze: boolean;
      band: string;
      score: number | null;
      description: string | null;
      rationale: string | null;
      /** The insight was formed from part of the change; the row says so rather than implying all. */
      truncated: boolean;
      correctedByOwner: boolean;
      /** A fresh run is outstanding. What is shown is the previous answer, still valid until replaced. */
      reanalyzing: boolean;
    };

/**
 * `canRequest` says insights are permitted for this workspace *and* the provider is configured. It
 * decides whether an analyze control can appear at all: with insights off there is no control, and
 * nothing a page renders can enqueue anything on its own.
 */
export function complexityDisplay(
  pullRequest: PullRequestListItem,
  options: { canRequest: boolean },
): ComplexityDisplay {
  /**
   * A run is outstanding: dispatched, or queued and not dispatched yet. Both mean the same thing
   * to a member — an answer is coming and asking again buys nothing — and they must be treated
   * alike here or the second click is invited during the whole of the queue's latency.
   */
  const outstanding = pullRequest.insightInFlight || pullRequest.insightRequested;
  const stage = pullRequest.insightInFlight ? 'dispatched' : 'requested';

  if (pullRequest.insightStatus === 'pending') {
    return { kind: 'pending', canAnalyze: false, stage };
  }
  if (pullRequest.complexityBand === null) {
    // Nothing to show yet. If something is owed, say so — including a re-run of a row whose last
    // attempt failed, which would otherwise fall back to reporting the old failure and no control.
    if (outstanding) return { kind: 'pending', canAnalyze: false, stage };
    return {
      kind: 'absent',
      // Only where there is something to ask for: no insight, and nothing outstanding.
      canAnalyze: options.canRequest,
      failureReason: pullRequest.insightFailureReason,
    };
  }
  return {
    kind: 'insight',
    /**
     * An insight can be asked for again (spec: "An insight can be asked for again"). A first
     * result that reads wrong is otherwise permanent for everyone but an owner with a score to
     * type, which is a correction, not a second look.
     *
     * Two exclusions. A human-corrected score is a decision, not an estimate, and no run may
     * overwrite it. And a row already re-analyzing has a run outstanding — offering the control
     * again would only invite paying twice for it.
     */
    canAnalyze: options.canRequest && !pullRequest.complexityCorrected && !outstanding,
    band: pullRequest.complexityBand,
    score: pullRequest.complexityScore,
    description: pullRequest.description,
    rationale: pullRequest.scoreRationale,
    truncated: pullRequest.diffTruncated,
    correctedByOwner: pullRequest.complexityCorrected,
    reanalyzing: outstanding,
  };
}
