/**
 * Classification as an `AiTask` (design D2).
 *
 * What was once this codebase's only provider is now a description of one question: a byte-stable
 * instruction block, a closed output schema, and the rule that a value outside the taxonomy is a
 * failure rather than something to round to its nearest neighbour. Which provider answers it, and
 * whether that provider batches, is decided in `src/ai/` and is invisible here.
 *
 * The payload rule is unchanged and is load-bearing: titles, bodies, commit messages, paths, and
 * counts — **never file contents** (spec: pr-insights "Classification remains free of source
 * code"). Insights read diffs; classification does not, and this change does not widen it.
 */
import type { AiTask, AiOutcome } from '../ai/provider';
import { interpretResult as applyValidator, type AiValidator } from '../ai/result';
import { isWorkType, type WorkType } from './model';
import { INSTRUCTION_PREFIX, WORK_TYPE_SCHEMA } from './prompt';

export interface ClassificationSuccess {
  customId: string;
  status: 'classified';
  workType: WorkType;
  confidence: number;
  rationale: string;
}

export interface ClassificationFailure {
  customId: string;
  status: 'failed';
  reason: string;
}

export type ClassificationOutcome = ClassificationSuccess | ClassificationFailure;

/**
 * Tokens per request. The output is three short fields, but this is not a budget for the output
 * alone: on models where adaptive thinking is on by default — Claude Sonnet 5 and Opus 5, unlike
 * Haiku 4.5 — `max_tokens` caps thinking *and* response text together. Sized for the answer plus
 * the reasoning that precedes it, because a ceiling that only fits the answer truncates it.
 *
 * It is a ceiling, not a spend: a model that does not think bills only what it generates.
 */
export const MAX_TOKENS_PER_CLASSIFICATION = 2048;

export interface ClassificationValue {
  workType: WorkType;
  confidence: number;
  rationale: string;
}

/**
 * The question, for a given model. Low effort: the judgement is a short one over a small space.
 */
export function classificationTask(model: string): AiTask {
  return {
    instructionPrefix: INSTRUCTION_PREFIX,
    schema: WORK_TYPE_SCHEMA as unknown as { [key: string]: unknown },
    schemaName: 'work_type',
    maxTokens: MAX_TOKENS_PER_CLASSIFICATION,
    model,
    effort: 'low',
  };
}

/**
 * Read one model payload. An out-of-set type, a malformed payload, or a missing field is a
 * failure — never coerced into the nearest valid type (spec: "The model returns an unrecognized
 * type").
 */
export const validateClassification: AiValidator<ClassificationValue> = (raw) => {
  if (raw === null || typeof raw !== 'object') {
    return { ok: false, reason: 'Model returned no structured output' };
  }
  const value = raw as { type?: unknown; confidence?: unknown; rationale?: unknown };
  if (!isWorkType(value.type)) {
    return {
      ok: false,
      reason: `Model returned work type outside the fixed set: ${String(value.type)}`,
    };
  }
  const confidence = typeof value.confidence === 'number' ? value.confidence : null;
  if (confidence === null || Number.isNaN(confidence)) {
    return { ok: false, reason: 'Model returned no usable confidence' };
  }
  return {
    ok: true,
    value: {
      workType: value.type,
      confidence: Math.min(1, Math.max(0, confidence)),
      rationale: typeof value.rationale === 'string' ? value.rationale : '',
    },
  };
};

/** Turn a transport outcome into the feature's own outcome. */
export function readOutcome(outcome: AiOutcome): ClassificationOutcome {
  const checked = applyValidator(outcome, validateClassification);
  if (checked.status === 'failed') {
    return { customId: checked.customId, status: 'failed', reason: checked.reason };
  }
  return { customId: checked.customId, status: 'classified', ...checked.value };
}

/** Interpret a raw model payload directly. The shape the taxonomy tests assert against. */
export function interpretResult(customId: string, raw: unknown): ClassificationOutcome {
  return readOutcome({ customId, status: 'ok', value: raw });
}
