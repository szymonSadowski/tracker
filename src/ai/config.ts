/**
 * Reading the AI configuration, without constructing anything (design D4).
 *
 * Deliberately free of both the vendor SDK and `server-only`: the version constants a feature
 * stores on every row incorporate the resolved model id (design R2), and the settings surface
 * reports whether a provider is configured. Neither should drag a provider SDK into the read
 * path — the whole point of the seam is that the product works with the provider absent.
 */
import { aiDefaults, type AiConfig } from '../config/env';
import type { AiFeature } from './provider';

/**
 * The provider identities a deployment may name.
 *
 * The first three answer in place, through one adapter over the AI SDK (`src/ai/sdk.ts`) — adding
 * a fourth is a factory line there and a value here. `anthropic-batch` is the odd one: the same
 * vendor through `messages.batches`, which accepts work and answers later. That is half the token
 * price and the wrong shape for a member watching a row, so it is a separate identity rather than
 * a mode of `anthropic` — what a deployment is choosing between is *cheap* and *prompt*, and that
 * is worth having to say out loud.
 */
export const AI_PROVIDERS = [
  'openai',
  'anthropic',
  'openai-compatible',
  'anthropic-batch',
] as const;
export type AiProviderName = (typeof AI_PROVIDERS)[number];

/** Providers that answer within the request, through the AI SDK. */
export function isSynchronous(provider: AiProviderName): boolean {
  return provider !== 'anthropic-batch';
}

/** Used when either Anthropic identity is selected and no model is configured. */
export const DEFAULT_ANTHROPIC_MODEL = 'claude-opus-5';

/**
 * Models that reject `output_config.effort` outright rather than ignoring it.
 *
 * Effort arrived with the Opus 4.5 / Sonnet 4.6 generation; the Haiku and Sonnet 4.5 families
 * return a 400 for it. A task's effort is a hint about how much thinking the question deserves —
 * losing it costs a little quality, so it is dropped rather than allowed to fail every request.
 */
const REJECTS_EFFORT = [/^claude-haiku-/, /^claude-sonnet-4-5/];

export function supportsEffort(model: string): boolean {
  return !REJECTS_EFFORT.some((pattern) => pattern.test(model));
}

export class AiConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AiConfigurationError';
  }
}

/**
 * The model a feature will use, or `null` when nothing determines one. Folded into each feature's
 * version constant so that switching provider or model makes existing rows stale rather than
 * mixing two models' output under one label (design R2).
 */
export function resolveModel(feature: AiFeature, config: AiConfig = aiDefaults()): string | null {
  const override = feature === 'classification' ? config.classificationModel : config.insightsModel;
  const model = override ?? config.model;
  if (model) return model;
  return config.provider === 'anthropic' || config.provider === 'anthropic-batch'
    ? DEFAULT_ANTHROPIC_MODEL
    : null;
}

/**
 * Check that configuration which is *set* can actually work. Absent configuration is not checked
 * here at all — that is the unconfigured state, and it is not an error.
 */
export function assertCoherent(feature: AiFeature, config: AiConfig): AiProviderName {
  if (!(AI_PROVIDERS as readonly string[]).includes(config.provider ?? '')) {
    throw new AiConfigurationError(
      `AI_PROVIDER must be one of ${AI_PROVIDERS.join(', ')}; got "${config.provider}"`,
    );
  }
  const provider = config.provider as AiProviderName;

  if (!config.apiKey) {
    throw new AiConfigurationError(`AI_API_KEY is required when AI_PROVIDER is "${provider}"`);
  }
  if (!resolveModel(feature, config)) {
    throw new AiConfigurationError(
      `AI_MODEL is required when AI_PROVIDER is "${provider}" and the feature sets no override`,
    );
  }
  if (provider === 'openai-compatible' && !config.baseUrl) {
    throw new AiConfigurationError(
      'AI_BASE_URL is required when AI_PROVIDER is "openai-compatible"',
    );
  }
  return provider;
}

/**
 * What an owner is told about the provider. `unconfigured` is distinct from `misconfigured`, and
 * both are distinct from a feature being turned off (spec: work-classification MODIFIED).
 */
export type ProviderState =
  | { state: 'unconfigured' }
  | { state: 'misconfigured'; reason: string }
  | { state: 'configured'; provider: AiProviderName; model: string };

export function providerState(feature: AiFeature, config: AiConfig = aiDefaults()): ProviderState {
  if (config.provider === undefined) return { state: 'unconfigured' };
  try {
    const provider = assertCoherent(feature, config);
    return { state: 'configured', provider, model: resolveModel(feature, config)! };
  } catch (error) {
    return { state: 'misconfigured', reason: error instanceof Error ? error.message : 'invalid' };
  }
}
