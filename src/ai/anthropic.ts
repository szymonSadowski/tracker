/**
 * The Anthropic batch adapter (design D2), lifted from what `AnthropicClassificationProvider`
 * did before the seam existed. Selected as `AI_PROVIDER=anthropic-batch`.
 *
 * The one module in the codebase that imports `@anthropic-ai/sdk`, and the only provider that
 * defers. Message Batches are half the standard price, which is worth having for work nobody is
 * waiting on — a bulk classification pass over a backfill. It is the wrong shape for work somebody
 * *is* waiting on: a member who clicked `AI Analyze` gets a submitted batch and a poll chain, and
 * the answer arrives in tens of minutes at best. That is what `AI_PROVIDER=anthropic` is for; it
 * reaches the same vendor and model through `src/ai/sdk.ts` and answers inside the job.
 */
import 'server-only';
import Anthropic from '@anthropic-ai/sdk';
import { parseJsonOutput } from './result';
import { supportsEffort } from './config';
import type { AiOutcome, AiProvider, AiRequest, AiTask, DeferredRun } from './provider';

/**
 * Batching is this adapter's business and nothing else's: `run` submits and defers, `resume`
 * drains once the batch has ended. Above the seam that is one interface with a deferral, not a
 * second kind of provider (design D2).
 */
export class AnthropicProvider implements AiProvider {
  readonly name = 'anthropic-batch';
  /** The one identity that defers: it accepts work and answers within the day (design D14). */
  readonly dispatch = 'batch' as const;

  private readonly client: Anthropic;

  constructor(
    readonly model: string,
    options: { apiKey?: string; client?: Anthropic } = {},
  ) {
    this.client = options.client ?? new Anthropic(options.apiKey ? { apiKey: options.apiKey } : {});
  }

  async run(
    task: AiTask,
    requests: readonly AiRequest[],
    _onItem: (outcome: AiOutcome) => Promise<void>,
  ): Promise<DeferredRun> {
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
    // Nothing has been answered yet, so `onItem` is not called here. The batch id is the token
    // the caller comes back with.
    return { token: batch.id };
  }

  async resume(
    batchId: string,
    onItem: (outcome: AiOutcome) => Promise<void>,
  ): Promise<{ pending: boolean }> {
    const batch = await this.client.messages.batches.retrieve(batchId);
    if (batch.processing_status !== 'ended') return { pending: true };

    for await (const entry of await this.client.messages.batches.results(batchId)) {
      if (entry.result.type !== 'succeeded') {
        await onItem({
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
        await onItem({
          customId: entry.custom_id,
          status: 'failed',
          reason: 'Model returned no text content',
          usage,
        });
        continue;
      }
      await onItem(parseJsonOutput(entry.custom_id, block.text, usage));
    }
    return { pending: false };
  }
}
