/**
 * What an AI feature's state is, and the one sentence that says it (design D13).
 *
 * Two features report side by side in workspace settings, and each of them is also reported on the
 * pull request list and on the complexity chart. That is five renderings of one small union, and
 * every one of them used to derive and word the state for itself. They disagreed exactly as you
 * would expect: settings said *the provider is not responding* — a claim nothing anywhere checks —
 * while the list, corrected once already, said the truthful thing next to it on the same screen.
 *
 * So the derivation and the wording live here, once, and the surfaces render what they are given.
 *
 * Nothing in this module touches a provider, a credential, or a database. It takes four numbers
 * and a provider state and returns a value and a string, which is why it can sit where both the
 * feature stores and the pages can reach it.
 */

/**
 * The states an owner needs told apart. Four of the six are causes an owner or an operator can act
 * on; `outstanding` and `running` are the feature working.
 *
 * `unavailable` is a claim about the *future* — that nothing is coming — so it requires that
 * nothing is owed. It used to be `failed > 0 && succeeded === 0`, which never consulted what was in
 * flight, so a workspace with one failure and four analyses running declared total failure over
 * work that was about to succeed. Work outstanding is its own state and says so.
 */
export type AiAvailability =
  'off' | 'unconfigured' | 'misconfigured' | 'unavailable' | 'outstanding' | 'running';

export type AiFeatureName = 'classification' | 'insights';

export interface AvailabilityInput {
  /** From `providerState`, without importing the seam that computes it. */
  provider: 'unconfigured' | 'misconfigured' | 'configured';
  /** Whether the workspace permits the feature at all. */
  enabled: boolean;
  /** Pull requests carrying a delivered result. */
  succeeded: number;
  /** Pull requests whose last attempt failed. */
  failed: number;
  /** Pull requests an answer is still owed for: requested, claimed, or awaiting a sweep. */
  outstanding: number;
}

/**
 * One derivation, used by both features.
 *
 * The order matters and is the order an owner can act in: what the deployment configured, then
 * what the workspace chose, then what the work has actually done.
 */
export function deriveAvailability(input: AvailabilityInput): AiAvailability {
  if (input.provider === 'unconfigured') return 'unconfigured';
  if (input.provider === 'misconfigured') return 'misconfigured';
  if (!input.enabled) return 'off';
  if (input.failed > 0 && input.succeeded === 0) {
    // The third input, and the one that was missing: an answer is still owed, so "every attempt
    // has failed" is a report on a run that has not finished.
    return input.outstanding > 0 ? 'outstanding' : 'unavailable';
  }
  return 'running';
}

/** The grammatical bits that differ between the two features, and nothing else. */
const WORDS: Record<AiFeatureName, { subject: string; attempt: string; attempts: string }> = {
  classification: {
    subject: 'Classification is',
    attempt: 'classification',
    attempts: 'classifications',
  },
  insights: { subject: 'Insights are', attempt: 'analysis', attempts: 'analyses' },
};

/**
 * How a state is described, wherever it is described.
 *
 * Deliberately says only what is known. There is no probe of the provider anywhere in this system,
 * so no sentence here asserts that one is up or down; what is known is how many attempts landed,
 * how many failed, and whether anything is still owed. And nothing here promises that work will
 * resume on a later pass — insights are requested rather than swept (design D12), so for that
 * feature nothing is coming until somebody asks.
 */
export function availabilityDescription(
  availability: AiAvailability,
  feature: AiFeatureName,
): string {
  const { subject, attempt, attempts } = WORDS[feature];
  switch (availability) {
    case 'off':
      return `${subject} turned off for this workspace.`;
    case 'unconfigured':
      return `This deployment names no model provider, so no ${attempt} runs and none fails on that account.`;
    case 'misconfigured':
      return `The model provider is configured incorrectly, so no ${attempt} can run.`;
    case 'unavailable':
      return `Every ${attempt} attempted so far has failed and nothing is outstanding. Each pull request that failed carries its own reason.`;
    case 'outstanding':
      return `No ${attempt} has succeeded yet and ${attempts} are still outstanding. Each pull request that failed carries its own reason.`;
    case 'running':
      return 'On.';
  }
}
