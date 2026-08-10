/**
 * Interpreting one model result (design D2).
 *
 * "The model returned something outside the set is a failure, not something to round to the
 * nearest valid value" is a property of every AI feature here, not of classification alone —
 * which is why this lives below the feature layer and takes the feature's validator as an
 * argument. Nothing in this module coerces.
 */
import type { AiOutcome, AiUsage } from './provider';

/**
 * A feature's reading of a raw model payload: either the value it wanted, or the reason the
 * payload is unusable. Returning a reason rather than throwing keeps a bad item a per-item
 * failure instead of a failed run.
 */
export type AiValidator<T> = (raw: unknown) => { ok: true; value: T } | { ok: false; reason: string };

/**
 * Parse a model's text output. A payload that is not JSON is a failure, never a guess.
 *
 * Usage rides along on every outcome, success or not: a request the model answered badly still
 * consumed tokens, and the ledger charges for work delivered rather than work liked (design D11).
 */
export function parseJsonOutput(customId: string, text: string, usage?: AiUsage): AiOutcome {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { customId, status: 'failed', reason: 'Model output was not valid JSON', usage };
  }
  if (parsed === null || typeof parsed !== 'object') {
    return { customId, status: 'failed', reason: 'Model returned no structured output', usage };
  }
  return { customId, status: 'ok', value: parsed, usage };
}

/**
 * Apply a feature's validator to an outcome the transport produced. A transport failure passes
 * through unchanged; a success is only a success if the feature recognises its contents.
 */
export function interpretResult<T>(
  outcome: AiOutcome,
  validate: AiValidator<T>,
): { customId: string; status: 'ok'; value: T } | { customId: string; status: 'failed'; reason: string } {
  if (outcome.status === 'failed') return outcome;
  const checked = validate(outcome.value);
  if (!checked.ok) {
    return { customId: outcome.customId, status: 'failed', reason: checked.reason };
  }
  return { customId: outcome.customId, status: 'ok', value: checked.value };
}
