/**
 * Constructing the configured provider (design D4).
 *
 * Two states, kept apart on purpose:
 *
 * - **Unconfigured.** `AI_PROVIDER` unset. This returns `null`, jobs return early with a reason,
 *   and nothing fails. Silence for "nothing was asked for" (spec: "An unconfigured provider is a
 *   named state, not a failure").
 * - **Incoherent.** `AI_PROVIDER` set to something that cannot work — an unknown identity, a
 *   missing key, `openai-compatible` with no base URL. That throws, naming the variable, because
 *   a deployment that asked for a provider and got silence would never find out.
 *
 * Everything that can be answered without building an adapter lives in `./config` instead, so the
 * read surfaces can report provider state without importing a vendor SDK.
 */
import 'server-only';
import { aiDefaults, type AiConfig } from '../config/env';
import { assertCoherent, resolveModel } from './config';
import { AnthropicProvider } from './anthropic';
import { OpenAiCompatibleProvider } from './openai-compatible';
import type { AiFeature, AiProvider } from './provider';

export function resolveProvider(
  feature: AiFeature,
  config: AiConfig = aiDefaults(),
): AiProvider | null {
  if (config.provider === undefined) return null;

  const provider = assertCoherent(feature, config);
  const model = resolveModel(feature, config)!;

  if (provider === 'anthropic') {
    return new AnthropicProvider(model, { apiKey: config.apiKey });
  }
  return new OpenAiCompatibleProvider(model, {
    baseUrl: config.baseUrl!,
    apiKey: config.apiKey!,
    bounds: {
      requestTimeoutMs: config.requestTimeoutMs,
      maxConcurrency: config.maxConcurrency,
      maxRetries: config.maxRetries,
    },
  });
}
