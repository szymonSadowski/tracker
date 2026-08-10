/**
 * Work classification: the closed taxonomy, the classification input, and its content hash
 * (spec: work-classification, design.md D6).
 *
 * This module is deliberately free of any provider dependency. What a pull request *is* — its
 * title, description, commit messages, and changed paths — is stored data, and deciding whether a
 * classification is still current is a hash comparison, not a model call.
 */
import { contentDigest } from '../ai/hash';
import { DEFAULT_ANTHROPIC_MODEL, resolveModel } from '../ai/config';

/**
 * The closed set. A value outside it is a classification failure, not something to coerce into
 * the nearest neighbour (spec: "The set SHALL be closed").
 */
export const WORK_TYPES = [
  'feature',
  'bug_fix',
  'refactor',
  'chore',
  'documentation',
  'test',
  'dependency',
] as const;

export type WorkType = (typeof WORK_TYPES)[number];

export function isWorkType(value: unknown): value is WorkType {
  return typeof value === 'string' && (WORK_TYPES as readonly string[]).includes(value);
}

/**
 * The Anthropic default, kept for the batch path when no model is configured. It is no longer the
 * source of truth: the model comes from configuration (design D4).
 */
export const CLASSIFICATION_MODEL = DEFAULT_ANTHROPIC_MODEL;

/** The prompt revision. Bump it whenever the instruction block or taxonomy changes. */
export const CLASSIFICATION_PROMPT_VERSION = 'v1';

/**
 * Prompt *and* model revision, so a bulk re-run can find the rows a revision left behind (spec:
 * "Classification is versioned and content-addressed").
 *
 * The resolved model id is part of it deliberately: changing the configured model changes the
 * results, and leaving two models' output under one label would make the version meaningless
 * (design R2). A deployment with no provider configured stores nothing, so the `none` case only
 * ever appears in a comparison that finds every row stale — which is correct.
 */
export function classificationVersion(): string {
  return `${CLASSIFICATION_PROMPT_VERSION}:${resolveModel('classification') ?? 'none'}`;
}

/** Paths per pull request included in the payload. Bounds both cost and prompt drift. */
export const MAX_PATHS_IN_PAYLOAD = 50;
export const MAX_COMMIT_MESSAGES_IN_PAYLOAD = 20;

export interface ClassificationInput {
  pullRequestId: string;
  title: string;
  body: string | null;
  commitMessages: string[];
  changedPaths: string[];
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;
}

/**
 * A hash over exactly the fields the classification reads. An unchanged pull request at the
 * current revision therefore makes no provider call — a lookup, not a heuristic (design.md D6).
 */
export function contentHash(input: ClassificationInput): string {
  return contentDigest({
    title: input.title,
    body: input.body ?? '',
    commitMessages: input.commitMessages,
    // Path order is an artefact of the query, not part of the change's identity.
    changedPaths: [...input.changedPaths].sort(),
  });
}
