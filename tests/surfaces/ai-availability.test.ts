/**
 * What an AI feature says about itself when it is configured, on, and not yet succeeding (design
 * D13, spec: pr-insights "Insight work is bounded and observable", analytics-dashboard "Insights
 * are configured and on but nothing has succeeded").
 *
 * The regression these guard is a boolean pair that was never wrong about its own inputs. The
 * derivation read `failed > 0 && succeeded === 0` and never consulted what was in flight, so a
 * workspace with one failure and four analyses running declared total failure over work that was
 * about to succeed. A test that fixes `pending: 0` passes on that bug, so every case here varies
 * what is outstanding and holds the other two counts still.
 *
 * And the assertions land on the rendered surface rather than on the enum, because the second half
 * of the defect was the wording: three independent renderings of one union, one of which asserted a
 * provider fault that nothing anywhere checks.
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, onTestFinished } from 'vitest';
import { databaseFixture } from '../helpers/db';
import {
  at,
  seedCommit,
  seedContributor,
  seedFile,
  seedPullRequest,
  seedRepository,
  seedWorkspace,
} from '../helpers/factories';
import { analyzePullRequest } from '../../src/analysis/service';
import { ComplexityView } from '../../src/ui/metric-charts';
import {
  availabilityDescription,
  deriveAvailability,
  type AiAvailability,
} from '../../src/surfaces/ai-availability';
import {
  claimInsights,
  insightState,
  listEligible,
  recordInsight,
  saveInsightSettings,
} from '../../src/insights/store';
import {
  classificationState,
  listEligible as listClassifiable,
  recordClassification,
  saveClassificationSettings,
} from '../../src/classification/store';

const db = databaseFixture();

function withEnv(name: string, value: string | undefined): void {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  onTestFinished(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

/** Configured and coherent: without it every state below collapses into `unconfigured`. */
function configuredProvider(): void {
  withEnv('AI_PROVIDER', 'openai-compatible');
  withEnv('AI_BASE_URL', 'https://openllm.example/v1');
  withEnv('AI_API_KEY', 'test-key');
  withEnv('AI_MODEL', 'test-model');
}

async function scenario() {
  const workspace = await seedWorkspace(db());
  const repository = await seedRepository(db(), workspace.id);
  const author = await seedContributor(db(), workspace.id, { login: 'ada' });
  await saveInsightSettings(db(), workspace.id, { enabled: true });
  await saveClassificationSettings(db(), workspace.id, { enabled: true });
  return { workspaceId: workspace.id, repositoryId: repository.id, author };
}

async function seedPr(workspaceId: string, repositoryId: string, authorContributorId: string) {
  const pr = await seedPullRequest(db(), {
    workspaceId,
    repositoryId,
    authorContributorId,
    title: 'Fix the rate limiter',
    body: 'Corrects an off-by-one.',
    mergedAt: at(4),
  });
  await seedFile(db(), {
    workspaceId,
    pullRequestId: pr.id,
    path: 'src/limiter.ts',
    additions: 4,
    deletions: 2,
  });
  await seedCommit(db(), { workspaceId, pullRequestId: pr.id, committedAt: at(2) });
  await db().transaction((tx) => analyzePullRequest(tx, pr.id));
  return pr;
}

describe('availability is derived from what is outstanding', () => {
  it('reports work outstanding rather than unavailable when a failure sits beside a claim', async () => {
    configuredProvider();
    const { workspaceId, repositoryId, author } = await scenario();
    await seedPr(workspaceId, repositoryId, author.id);
    await seedPr(workspaceId, repositoryId, author.id);

    // One attempt failed. Nothing has succeeded. That much is fixed for both halves of this test.
    const eligible = await listEligible(db(), workspaceId);
    await recordInsight(db(), workspaceId, eligible[0]!, {
      status: 'failed',
      reason: 'provider said no',
    });
    // And the second is in flight, which is the input the derivation used to be missing.
    await claimInsights(db(), workspaceId, 'run-1', [eligible[1]!], 'sync');

    const outstanding = await insightState(db(), workspaceId);
    expect(outstanding).toMatchObject({ failed: 1, insighted: 0, pending: 1 });
    expect(outstanding.availability).toBe('outstanding');

    // Read on the surface an owner or a viewer actually sees.
    const markup = renderToStaticMarkup(
      ComplexityView({ buckets: [], availability: outstanding.availability }),
    );
    expect(markup).toContain('still outstanding');
    expect(markup).not.toContain('Every analysis attempted so far has failed');
  });

  it('reports unavailable once nothing is owed, with the same failures behind it', async () => {
    configuredProvider();
    const { workspaceId, repositoryId, author } = await scenario();
    await seedPr(workspaceId, repositoryId, author.id);
    await seedPr(workspaceId, repositoryId, author.id);

    // The one thing that differs from the case above: nothing is in flight. Both pull requests
    // failed, so the two counts the old derivation read are the ones it read before.
    for (const input of await listEligible(db(), workspaceId)) {
      await recordInsight(db(), workspaceId, input, {
        status: 'failed',
        reason: 'provider said no',
      });
    }

    const state = await insightState(db(), workspaceId);
    expect(state).toMatchObject({ failed: 2, insighted: 0, pending: 0 });
    expect(state.availability).toBe('unavailable');

    const markup = renderToStaticMarkup(
      ComplexityView({ buckets: [], availability: state.availability }),
    );
    expect(markup).toContain('Every analysis attempted so far has failed');
    // Never a diagnosis of the provider: nothing in this system probes one.
    expect(markup).not.toContain('not responding');
  });

  it('makes the same distinction for classification, so the two cannot contradict each other', async () => {
    configuredProvider();
    const { workspaceId, repositoryId, author } = await scenario();
    await seedPr(workspaceId, repositoryId, author.id);
    await seedPr(workspaceId, repositoryId, author.id);

    const eligible = await listClassifiable(db(), workspaceId);
    await recordClassification(db(), workspaceId, eligible[0]!, {
      status: 'failed',
      reason: 'provider said no',
    });

    // One failed, one still awaiting a pass: classification is swept, so a backlog is work that is
    // genuinely coming, and it is what "outstanding" means for this feature.
    const running = await classificationState(db(), workspaceId);
    expect(running).toMatchObject({ failed: 1, classified: 0, pending: 1 });
    expect(running.availability).toBe('outstanding');

    await recordClassification(db(), workspaceId, eligible[1]!, {
      status: 'failed',
      reason: 'provider said no',
    });

    const exhausted = await classificationState(db(), workspaceId);
    expect(exhausted).toMatchObject({ failed: 2, classified: 0, pending: 0 });
    expect(exhausted.availability).toBe('unavailable');
  });

  it('agrees with insights on the same three counts, because one function decides both', () => {
    const counts = { provider: 'configured' as const, enabled: true, succeeded: 0, failed: 1 };
    expect(deriveAvailability({ ...counts, outstanding: 3 })).toBe('outstanding');
    expect(deriveAvailability({ ...counts, outstanding: 0 })).toBe('unavailable');
    // A success anywhere makes the feature working, whatever else failed.
    expect(deriveAvailability({ ...counts, succeeded: 1, outstanding: 0 })).toBe('running');
    // The three an owner or an operator can act on still come first and in order.
    expect(deriveAvailability({ ...counts, enabled: false, outstanding: 0 })).toBe('off');
    expect(
      deriveAvailability({ ...counts, provider: 'unconfigured', enabled: false, outstanding: 0 }),
    ).toBe('unconfigured');
    expect(
      deriveAvailability({ ...counts, provider: 'misconfigured', enabled: true, outstanding: 0 }),
    ).toBe('misconfigured');
  });
});

describe('the description of a state has one source', () => {
  const STATES: AiAvailability[] = [
    'off',
    'unconfigured',
    'misconfigured',
    'unavailable',
    'outstanding',
    'running',
  ];

  it('gives every state a description for both features', () => {
    for (const state of STATES) {
      for (const feature of ['insights', 'classification'] as const) {
        expect(availabilityDescription(state, feature).length).toBeGreaterThan(0);
      }
    }
  });

  it('never asserts a provider fault, which nothing establishes', () => {
    for (const state of STATES) {
      for (const feature of ['insights', 'classification'] as const) {
        const text = availabilityDescription(state, feature);
        expect(text).not.toMatch(/not responding|unreachable|provider is down/i);
        // Nor that work will resume by itself: insights are requested, never swept (design D12).
        expect(text).not.toMatch(/will resume|later run/i);
      }
    }
  });

  it('is the string the surfaces render, rather than each wording the union itself', () => {
    for (const state of STATES) {
      if (state === 'running') continue;
      const markup = renderToStaticMarkup(ComplexityView({ buckets: [], availability: state }));
      // React escapes the apostrophe-free copy verbatim; a surface that reworded it would fail here.
      expect(markup).toContain(availabilityDescription(state, 'insights'));
    }
  });
});
