/**
 * The Anthropic batch adapter (design D2), lifted from what `AnthropicClassificationProvider`
 * did before the seam existed.
 *
 * The one module in the codebase that imports `@anthropic-ai/sdk`. Message Batches are half the
 * standard price and both AI features are entirely latency-insensitive, so this shape is worth
 * keeping even though the default deployment target has no batch mechanism.
 */
import 'server-only';
import Anthropic from '@anthropic-ai/sdk';
import { parseJsonOutput } from './result';
import { supportsEffort } from './config';
import type { AiOutcome, AiRequest, AiTask, BatchAiProvider } from './provider';

export class AnthropicProvider implements BatchAiProvider {
  readonly kind = 'batch' as const;
  readonly name = 'anthropic';

  private readonly client: Anthropic;

  constructor(
    readonly model: string,
    options: { apiKey?: string; client?: Anthropic } = {},
  ) {
    this.client = options.client ?? new Anthropic(options.apiKey ? { apiKey: options.apiKey } : {});
  }

  async submit(task: AiTask, requests: readonly AiRequest[]): Promise<{ batchId: string }> {
    const batch = await this.client.messages.batches.create({
      requests: requests.map((request) => ({
        custom_id: request.customId,
        params: {
          model: task.model,
          max_tokens: task.maxTokens,
          // The instruction block is byte-identical across every request in every batch, and
          // carries the cache breakpoint. The per-item content follows it, in the user turn,
          // where a change costs nothing already cached.
          system: [
            {
              type: 'text',
              text: task.instructionPrefix,
              cache_control: { type: 'ephemeral' },
            },
          ],
          // A schema-constrained output makes "the shape is fixed" the normal path rather than a
          // validation branch. The feature still validates: the transport is not trusted.
          //
          // Effort is sent only where it is accepted — the Haiku family returns a 400 for it, and
          // a hint about thinking depth is not worth failing every request over.
          output_config: {
            ...(task.effort && supportsEffort(task.model) ? { effort: task.effort } : {}),
            format: { type: 'json_schema', schema: task.schema },
          },
          messages: [{ role: 'user', content: request.content }],
        },
      })),
    });
    return { batchId: batch.id };
  }

  async ended(batchId: string): Promise<boolean> {
    const batch = await this.client.messages.batches.retrieve(batchId);
    return batch.processing_status === 'ended';
  }

  async results(batchId: string): Promise<AiOutcome[]> {
    const outcomes: AiOutcome[] = [];
    for await (const entry of await this.client.messages.batches.results(batchId)) {
      if (entry.result.type !== 'succeeded') {
        outcomes.push({
          customId: entry.custom_id,
          status: 'failed',
          reason: `Batch request ${entry.result.type}`,
        });
        continue;
      }
      // What this request actually consumed, so the ledger settles against reported usage rather
      // than against the estimate that seeded the gate (design D11).
      const reported = entry.result.message.usage;
      const usage = reported
        ? { inputTokens: reported.input_tokens, outputTokens: reported.output_tokens }
        : undefined;

      const block = entry.result.message.content.find((item) => item.type === 'text');
      if (!block || block.type !== 'text') {
        outcomes.push({
          customId: entry.custom_id,
          status: 'failed',
          reason: 'Model returned no text content',
          usage,
        });
        continue;
      }
      outcomes.push(parseJsonOutput(entry.custom_id, block.text, usage));
    }
    return outcomes;
  }
}
