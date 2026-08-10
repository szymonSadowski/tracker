/**
 * The insight's shape: the score, the band, and what makes an insight stale (spec: pr-insights,
 * design D6, D7).
 *
 * Provider-free by construction, exactly as `src/classification/model.ts` is. Deciding whether a
 * pull request needs a new insight is a hash comparison over stored data — it does not fetch a
 * diff, and it cannot, because content-addressing cannot hash a payload it would have to fetch in
 * order to decide whether to fetch it.
 */
import { contentDigest } from '../ai/hash';
import { resolveModel } from '../ai/config';

/** The closed band set. A value outside it is a failure, not something to round. */
export const COMPLEXITY_BANDS = ['low', 'medium', 'high'] as const;
export type ComplexityBand = (typeof COMPLEXITY_BANDS)[number];

export function isComplexityBand(value: unknown): value is ComplexityBand {
  return typeof value === 'string' && (COMPLEXITY_BANDS as readonly string[]).includes(value);
}

export const MIN_COMPLEXITY_SCORE = 1;
export const MAX_COMPLEXITY_SCORE = 5;

export function isComplexityScore(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_COMPLEXITY_SCORE &&
    value <= MAX_COMPLEXITY_SCORE
  );
}

/**
 * The fixed mapping (design D6). The model returns only the score; asking it for both invites a
 * result that says `4` and `low`, which is a contradiction with no correct resolution.
 */
export function bandForScore(score: number): ComplexityBand {
  if (score <= 2) return 'low';
  if (score === 3) return 'medium';
  return 'high';
}

/** The prompt revision. Bump it whenever the instruction block or the band mapping changes. */
export const INSIGHT_PROMPT_VERSION = 'v1';

/**
 * Prompt *and* model revision. A bulk re-run finds the rows an older revision left behind, and
 * changing the configured model does not leave two models' output under one label (design R2).
 */
export function insightVersion(): string {
  return `${INSIGHT_PROMPT_VERSION}:${resolveModel('insights') ?? 'none'}`;
}

/** Paths and commit messages per pull request in the payload, matching classification's bounds. */
export const MAX_PATHS_IN_PAYLOAD = 50;
export const MAX_COMMIT_MESSAGES_IN_PAYLOAD = 20;

export interface InsightInput {
  pullRequestId: string;
  repositoryId: string;
  /** Needed to fetch the diff; never part of the hash. */
  owner: string;
  repo: string;
  number: number;
  title: string;
  body: string | null;
  commitMessages: string[];
  changedPaths: string[];
  /**
   * The pull request's commit oids. `pull_requests` stores only `head_ref`, so this is the
   * available equivalent of a head SHA — and it is exactly as sensitive: the oids change if and
   * only if the diff changes (design D7).
   */
  commitOids: string[];
}

/**
 * A hash over exactly what the insight reads. Line counts are not in it — size is not complexity,
 * and a change that only moves the counts is not a change the model would read differently.
 */
export function insightContentHash(input: InsightInput): string {
  return contentDigest({
    title: input.title,
    body: input.body ?? '',
    commitMessages: input.commitMessages,
    changedPaths: [...input.changedPaths].sort(),
    commitOids: [...input.commitOids].sort(),
  });
}
