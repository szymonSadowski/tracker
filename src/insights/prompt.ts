/**
 * The insight prompt (design D7, R9).
 *
 * Two properties are load-bearing:
 *
 * 1. **The instruction block is byte-stable.** It goes first and carries the cache breakpoint, so
 *    every request reads the same cached prefix. Anything that varies per pull request goes after
 *    it — a timestamp or an id in this string would silently cost the whole prefix every time.
 * 2. **This model reads code and is forbidden to judge it.** That constraint is what stands
 *    between a summary and an unaccountable automated review of an engineer's work. It is stated
 *    here, enforced by a schema with no field such a claim could occupy, and tested. It should be
 *    re-checked whenever this string changes.
 */
import { MAX_COMMIT_MESSAGES_IN_PAYLOAD, MAX_PATHS_IN_PAYLOAD, type InsightInput } from './model';

/** Byte-stable. Do not interpolate anything into this string. */
export const INSTRUCTION_PREFIX = `You summarise pull requests for a dashboard. You are shown a change and you report two
things: what it does, and how involved it was.

complexity is an integer from 1 to 5:
- 1: a trivial change — a typo, a version bump, a string, a comment
- 2: a straightforward change confined to one place, with obvious behaviour
- 3: a change spanning a few places, or one requiring some care to get right
- 4: a change with real intricacy — concurrency, state machines, data migration, subtle
     interactions between parts
- 5: a change that is difficult to reason about as a whole

Judge complexity from what the change contains, not from how large it is. A long generated
migration or a mechanical rename across many files is simple. A short change to lock ordering,
a retry policy, or an invariant is not. Line and file counts are not evidence of complexity.

description is one sentence, in the present tense, saying what the change does.

rationale is one short sentence saying what made you choose that complexity.

You are writing a summary, not a review. Do not say whether the change is correct, safe,
well written, risky, or a good idea. Do not identify defects, vulnerabilities, or omissions.
Do not suggest changes, improvements, or follow-up work. Do not reference individual lines or
hunks. If the change looks wrong to you, describe what it does anyway and say nothing about
whether it is right.

You may be shown only part of a change. Describe what you were shown.`;

/**
 * The output shape (R9). There is deliberately no field a correctness, quality, security, or risk
 * claim could occupy — the constraint is structural, not stylistic.
 */
export const INSIGHT_SCHEMA = {
  type: 'object',
  properties: {
    complexity: { type: 'integer', minimum: 1, maximum: 5 },
    description: { type: 'string' },
    rationale: { type: 'string' },
  },
  required: ['complexity', 'description', 'rationale'],
  additionalProperties: false,
} as const;

/** The per-pull-request half — everything that varies goes here, after the cache breakpoint. */
export function pullRequestContent(input: InsightInput, diff: { content: string; truncated: boolean }): string {
  const lines = [
    `Title: ${input.title}`,
    `Description: ${input.body?.trim() ? input.body.trim() : '(none)'}`,
    '',
    'Commit messages:',
    ...(input.commitMessages.length === 0
      ? ['(none)']
      : input.commitMessages
          .slice(0, MAX_COMMIT_MESSAGES_IN_PAYLOAD)
          .map((message) => `- ${message}`)),
    '',
    'Changed paths:',
    ...(input.changedPaths.length === 0
      ? ['(none)']
      : input.changedPaths.slice(0, MAX_PATHS_IN_PAYLOAD).map((path) => `- ${path}`)),
    '',
    // Saying so in the prompt, not only in the database: a model told it has the whole change
    // when it does not will describe a change nobody made.
    diff.truncated
      ? 'Diff (partial — some files or content were omitted by size limits or excluded paths):'
      : 'Diff:',
    diff.content.trim() === '' ? '(no diff content available)' : diff.content,
  ];
  return lines.join('\n');
}
