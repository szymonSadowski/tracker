/**
 * What one pull request row says about its insight (design D1, D9, D12).
 *
 * Three states that are not the same thing and must not be shown the same way: *pending* means a
 * run has been dispatched for this row, *unavailable* means nobody has asked, and a band means
 * there is an insight. Which of the three a row is in comes from the row; whether asking is
 * possible at all comes from the workspace.
 *
 * This is a function of stored values and nothing else — which is the point. The rule it carries,
 * *"the control appears only where there is something to ask for, and rendering it starts
 * nothing"*, used to be an expression inside a JSX ternary, and the only way to check it was to
 * read the page source and match a regular expression against it.
 */
import type { PullRequestListItem } from '../analysis/aggregate';

export type ComplexityDisplay =
  /** A run is in flight. Not a backlog position: somebody asked, and it has been dispatched. */
  | { kind: 'pending'; canAnalyze: false }
  /** Nobody has asked, or the last attempt failed. Under a request-driven trigger this is the
   *  ordinary case, not a queue that is behind. */
  | { kind: 'absent'; canAnalyze: boolean; failureReason: string | null }
  | {
      kind: 'insight';
      canAnalyze: false;
      band: string;
      score: number | null;
      description: string | null;
      rationale: string | null;
      /** The insight was formed from part of the change; the row says so rather than implying all. */
      truncated: boolean;
      correctedByOwner: boolean;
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
  if (pullRequest.insightStatus === 'pending') {
    return { kind: 'pending', canAnalyze: false };
  }
  if (pullRequest.complexityBand === null) {
    return {
      kind: 'absent',
      // Only where there is something to ask for: no insight, and none in flight.
      canAnalyze: options.canRequest,
      failureReason: pullRequest.insightFailureReason,
    };
  }
  return {
    kind: 'insight',
    canAnalyze: false,
    band: pullRequest.complexityBand,
    score: pullRequest.complexityScore,
    description: pullRequest.description,
    rationale: pullRequest.scoreRationale,
    truncated: pullRequest.diffTruncated,
    correctedByOwner: pullRequest.complexityCorrected,
  };
}
