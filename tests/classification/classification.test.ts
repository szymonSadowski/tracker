/**
 * Work classification (spec: work-classification).
 *
 * The property under test throughout is containment: classification is versioned, cached,
 * bounded, correctable, and — above all — incapable of moving a deterministic number.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { databaseFixture } from '../helpers/db';
import {
  at,
  BASE_TIME,
  seedContributor,
  seedFile,
  seedPullRequest,
  seedRepository,
  seedUser,
  seedWorkspace,
} from '../helpers/factories';
import { workspaceScope } from '../../src/db/scope';
import { analyzePullRequest } from '../../src/analysis/service';
import { workMixSeries } from '../../src/analysis/series';
import {
  collectClassificationBatch,
  startClassificationBatch,
  validateClassification,
  CLASSIFICATION_JOB_PRIORITY,
} from '../../src/classification/service';
import { FILL_IN_JOB_PRIORITY } from '../../src/ingest/file-fill-in';
import { saveInsightSettings } from '../../src/insights/store';
import {
  classificationState,
  correctClassification,
  listEligible,
  saveClassificationSettings,
} from '../../src/classification/store';
import { contentHash, type ClassificationInput } from '../../src/classification/model';
import { pullRequestContent } from '../../src/classification/prompt';
import { interpretResult } from '../../src/ai/result';
import { resolveProvider } from '../../src/ai/resolve';
import { BATCH_RUN_TTL_MS } from '../../src/ai/claims';
import { countJobs } from '../../src/jobs/queue';
import { handlers } from '../../src/jobs/handlers';
import type { AiOutcome, AiProvider, AiRequest, AiTask } from '../../src/ai/provider';

const db = databaseFixture();

/**
 * A provider that records what it was asked and answers from a script. No network.
 *
 * It answers with raw model payloads rather than interpreted outcomes, because the point of the
 * seam is that the *feature* decides what a payload means (design D2).
 */
class FakeProvider implements AiProvider {
  readonly name = 'fake';
  readonly model = 'fake-model';
  readonly dispatch = 'batch' as const;
  submitted: AiRequest[][] = [];
  batches = 0;
  endedAfter = 0;
  private polls = 0;

  constructor(private readonly answers: (customId: string) => AiOutcome) {}

  /** Defers, as a batching provider does: nothing is answered until `resume`. */
  async run(_task: AiTask, requests: readonly AiRequest[]) {
    this.submitted.push([...requests]);
    this.batches++;
    return { token: `batch-${this.batches}` };
  }

  async resume(_token: string, onItem: (outcome: AiOutcome) => Promise<void>) {
    if (this.polls++ < this.endedAfter) return { pending: true };
    for (const request of this.submitted.at(-1)!) {
      await onItem(this.answers(request.customId));
    }
    return { pending: false };
  }
}

/** The same script over a provider with no batch mechanism (spec: ai-provider). */
class FakeSyncProvider implements AiProvider {
  readonly name = 'fake-sync';
  readonly model = 'fake-model';
  readonly dispatch = 'sync' as const;
  seen: AiRequest[] = [];

  constructor(private readonly answers: (customId: string) => AiOutcome) {}

  async run(
    _task: AiTask,
    requests: readonly AiRequest[],
    onItem: (o: AiOutcome) => Promise<void>,
  ) {
    for (const request of requests) {
      this.seen.push(request);
      await onItem(this.answers(request.customId));
    }
    return undefined;
  }
}

const classifiedAs =
  (workType: string, confidence = 0.9) =>
  (customId: string): AiOutcome => ({
    customId,
    status: 'ok',
    value: { type: workType, confidence, rationale: 'because' },
  });

async function scenario(options: { enabled?: boolean } = {}) {
  const workspace = await seedWorkspace(db());
  const repository = await seedRepository(db(), workspace.id);
  const author = await seedContributor(db(), workspace.id, { login: 'ada' });
  await saveClassificationSettings(db(), workspace.id, { enabled: options.enabled ?? true });
  return { workspaceId: workspace.id, repositoryId: repository.id, author };
}

async function seedClassifiablePullRequest(
  workspaceId: string,
  repositoryId: string,
  authorContributorId: string,
  overrides: { title?: string; body?: string; mergedAt?: Date } = {},
) {
  const pr = await seedPullRequest(db(), {
    workspaceId,
    repositoryId,
    authorContributorId,
    title: overrides.title ?? 'Fix the rate limiter',
    body: overrides.body ?? 'Corrects an off-by-one in the token bucket.',
    mergedAt: overrides.mergedAt ?? at(4),
  });
  await seedFile(db(), {
    workspaceId,
    pullRequestId: pr.id,
    path: 'src/limiter.ts',
    additions: 4,
    deletions: 2,
  });
  await db().transaction((tx) => analyzePullRequest(tx, pr.id));
  return pr;
}

describe('the classification payload', () => {
  it('is built from stored data and contains no file contents', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedClassifiablePullRequest(workspaceId, repositoryId, author.id);

    const [input] = await listEligible(db(), workspaceId);
    const payload = pullRequestContent(input!);

    expect(payload).toContain('Fix the rate limiter');
    expect(payload).toContain('src/limiter.ts');
    // Paths, counts, and prose only — no diff hunks, no source lines.
    expect(payload).not.toContain('function');
    expect(payload).not.toMatch(/^@@|^\+\+\+|^---$/m);
  });

  it('rejects a work type outside the fixed set rather than coercing it', () => {
    const outcome = interpretResult(
      {
        customId: 'pr-1',
        status: 'ok',
        value: { type: 'performance', confidence: 0.99, rationale: 'x' },
      },
      validateClassification,
    );

    expect(outcome.status).toBe('failed');
    expect(outcome.status === 'failed' && outcome.reason).toContain('outside the fixed set');
  });
});

describe('eligibility', () => {
  it('makes no provider call for an unchanged pull request at the current revision', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedClassifiablePullRequest(workspaceId, repositoryId, author.id);
    const provider = new FakeProvider(classifiedAs('bug_fix'));

    await startClassificationBatch(db(), workspaceId, { provider });
    await collectClassificationBatch(db(), workspaceId, 'batch-1', { provider });
    const second = await startClassificationBatch(db(), workspaceId, { provider });

    expect(second.enqueued).toBe(0);
    expect(provider.batches).toBe(1);
  });

  it('makes a pull request eligible again when its description changes', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    const pr = await seedClassifiablePullRequest(workspaceId, repositoryId, author.id);
    const provider = new FakeProvider(classifiedAs('bug_fix'));
    await startClassificationBatch(db(), workspaceId, { provider });
    await collectClassificationBatch(db(), workspaceId, 'batch-1', { provider });

    await db().query('UPDATE pull_requests SET body = $2 WHERE id = $1', [
      pr.id,
      'Actually adds a new limiter strategy.',
    ]);

    expect(await listEligible(db(), workspaceId)).toHaveLength(1);
  });

  it('hashes only the fields the classification reads', () => {
    const base: ClassificationInput = {
      pullRequestId: 'a',
      title: 'Add limiter',
      body: 'text',
      commitMessages: ['one'],
      changedPaths: ['b.ts', 'a.ts'],
      additions: 10,
      deletions: 2,
      changedFiles: 2,
    };

    // Path order is not part of the identity; line counts are not part of the hash at all.
    expect(contentHash({ ...base, changedPaths: ['a.ts', 'b.ts'] })).toBe(contentHash(base));
    expect(contentHash({ ...base, additions: 999 })).toBe(contentHash(base));
    expect(contentHash({ ...base, title: 'Other' })).not.toBe(contentHash(base));
  });
});

describe('failure and absence', () => {
  it('leaves pull requests unclassified and eligible when the provider is unavailable', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedClassifiablePullRequest(workspaceId, repositoryId, author.id);
    const broken: AiProvider = {
      name: 'broken',
      model: 'fake-model',
      dispatch: 'batch',
      run: async () => {
        throw new Error('provider unreachable');
      },
    };

    await expect(startClassificationBatch(db(), workspaceId, { provider: broken })).rejects.toThrow(
      'provider unreachable',
    );

    expect(await listEligible(db(), workspaceId)).toHaveLength(1);
    const { rows } = await db().query('SELECT * FROM pr_classifications');
    expect(rows).toHaveLength(0);
  });

  it('records a failure without assigning a fallback work type', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedClassifiablePullRequest(workspaceId, repositoryId, author.id);
    const provider = new FakeProvider((customId) => ({
      customId,
      status: 'failed',
      reason: 'Model returned no structured output',
    }));

    await startClassificationBatch(db(), workspaceId, { provider });
    await collectClassificationBatch(db(), workspaceId, 'batch-1', { provider });

    const { rows } = await db().query<{ status: string; work_type: string | null }>(
      'SELECT status, work_type FROM pr_classifications',
    );
    expect(rows[0]).toEqual({ status: 'failed', work_type: null });
  });

  it('does nothing at all when classification is disabled for the workspace', async () => {
    const { workspaceId, repositoryId, author } = await scenario({ enabled: false });
    const pr = await seedClassifiablePullRequest(workspaceId, repositoryId, author.id);
    const before = await db().query('SELECT * FROM pr_analysis WHERE pull_request_id = $1', [
      pr.id,
    ]);
    const provider = new FakeProvider(classifiedAs('feature'));

    const outcome = await startClassificationBatch(db(), workspaceId, { provider });

    expect(outcome.enqueued).toBe(0);
    expect(provider.batches).toBe(0);
    // Every deterministic metric is exactly as it was.
    const after = await db().query('SELECT * FROM pr_analysis WHERE pull_request_id = $1', [pr.id]);
    expect(after.rows).toEqual(before.rows);
  });
});

/**
 * The checkpoint for the provider seam: classification is the feature that already has tests, and
 * it must behave identically on a provider that batches and one that does not (spec: ai-provider
 * "The same feature runs on both providers").
 */
describe('classification on a provider with no batch mechanism', () => {
  it('stores results in the same shape a batch produces, with nothing left to collect', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedClassifiablePullRequest(workspaceId, repositoryId, author.id);
    const provider = new FakeSyncProvider(classifiedAs('bug_fix'));

    const outcome = await startClassificationBatch(db(), workspaceId, { provider });

    expect(outcome.enqueued).toBe(1);
    expect(outcome.classified).toBe(1);
    // Nothing is outstanding: a sync run has written everything by the time it returns.
    expect(outcome.batchId).toBeNull();
    expect(await countJobs(db(), { workspaceId, type: 'workspace.collect_classifications' })).toBe(
      0,
    );

    const { rows } = await db().query<{ status: string; work_type: string; confidence: number }>(
      'SELECT status, work_type, confidence FROM pr_classifications',
    );
    expect(rows[0]).toMatchObject({ status: 'classified', work_type: 'bug_fix' });
    // And it is not eligible again, exactly as after a batch run.
    expect(await listEligible(db(), workspaceId)).toHaveLength(0);
  });

  it('records a non-conforming answer as a failure without a fallback type', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedClassifiablePullRequest(workspaceId, repositoryId, author.id);
    const provider = new FakeSyncProvider((customId) => ({
      customId,
      status: 'ok',
      value: { type: 'performance', confidence: 0.99, rationale: 'x' },
    }));

    const outcome = await startClassificationBatch(db(), workspaceId, { provider });

    expect(outcome.failed).toBe(1);
    const { rows } = await db().query<{ status: string; work_type: string | null }>(
      'SELECT status, work_type FROM pr_classifications',
    );
    expect(rows[0]).toEqual({ status: 'failed', work_type: null });
  });

  it('sends the same payload to both provider kinds, and no file contents to either', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedClassifiablePullRequest(workspaceId, repositoryId, author.id);
    const sync = new FakeSyncProvider(classifiedAs('bug_fix'));
    await startClassificationBatch(db(), workspaceId, { provider: sync });

    await db().query('DELETE FROM pr_classifications');
    const batch = new FakeProvider(classifiedAs('bug_fix'));
    await startClassificationBatch(db(), workspaceId, { provider: batch });

    expect(sync.seen).toEqual(batch.submitted[0]);
    expect(sync.seen[0]!.content).not.toMatch(/^@@|^\+\+\+/m);
  });
});

/**
 * The schedule is what makes an enabled feature actually run. Both AI features ride
 * `workspace.schedule_syncs`, behind ingestion, and neither is enqueued for a workspace that has
 * not turned it on.
 */
describe('scheduling', () => {
  async function schedule(workspaceId: string) {
    await handlers['workspace.schedule_syncs']!({
      db: db(),
      workspaceId,
      payload: {},
      log: () => {},
    } as never);
  }

  it('enqueues nothing for a workspace with both features off', async () => {
    const workspace = await seedWorkspace(db());

    await schedule(workspace.id);

    expect(
      await countJobs(db(), {
        workspaceId: workspace.id,
        type: 'workspace.classify_pull_requests',
      }),
    ).toBe(0);
    expect(
      await countJobs(db(), { workspaceId: workspace.id, type: 'workspace.generate_insights' }),
    ).toBe(0);
  });

  it('enqueues classification once it is on, at a priority behind ingestion', async () => {
    const { workspaceId } = await scenario({ enabled: true });

    await schedule(workspaceId);

    expect(await countJobs(db(), { workspaceId, type: 'workspace.classify_pull_requests' })).toBe(
      1,
    );
    const { rows } = await db().query<{ priority: number }>(
      "SELECT priority FROM jobs WHERE type = 'workspace.classify_pull_requests'",
    );
    expect(rows[0]!.priority).toBe(CLASSIFICATION_JOB_PRIORITY);
    // Behind the file fill-in, which is itself behind incremental sync.
    expect(rows[0]!.priority).toBeGreaterThan(FILL_IN_JOB_PRIORITY);
  });

  it('collapses a repeated schedule into one pending job', async () => {
    const { workspaceId } = await scenario({ enabled: true });

    await schedule(workspaceId);
    await schedule(workspaceId);
    await schedule(workspaceId);

    expect(await countJobs(db(), { workspaceId, type: 'workspace.classify_pull_requests' })).toBe(
      1,
    );
  });

  /**
   * The schedule never enqueues insight work, on or off (design D12, spec: pr-insights "Insights
   * are generated on request, never swept"). Turning the feature on permits generation; a member
   * asking for a pull request starts it.
   */
  it('never enqueues insights, whether or not the workspace has them turned on', async () => {
    const { workspaceId } = await scenario({ enabled: true });
    await schedule(workspaceId);
    expect(await countJobs(db(), { workspaceId, type: 'workspace.generate_insights' })).toBe(0);

    await saveInsightSettings(db(), workspaceId, { enabled: true });
    await schedule(workspaceId);

    expect(await countJobs(db(), { workspaceId, type: 'workspace.generate_insights' })).toBe(0);
    expect(await countJobs(db(), { workspaceId, type: 'workspace.classify_pull_requests' })).toBe(
      1,
    );
  });
});

describe('an unconfigured deployment', () => {
  it('reports the provider as unconfigured, distinctly from off and from unavailable', async () => {
    const { workspaceId } = await scenario({ enabled: true });

    // No AI_PROVIDER is set anywhere in the test environment.
    expect(resolveProvider('classification')).toBeNull();
    const state = await classificationState(db(), workspaceId);
    expect(state.availability).toBe('unconfigured');
    expect(state.provider).toEqual({ state: 'unconfigured' });

    const off = await scenario({ enabled: false });
    expect((await classificationState(db(), off.workspaceId)).availability).toBe('unconfigured');
  });

  it('runs the job as a normal early return rather than a failure', async () => {
    const workspace = await seedWorkspace(db());
    await saveClassificationSettings(db(), workspace.id, { enabled: true });
    const logged: unknown[] = [];

    await handlers['workspace.classify_pull_requests']!({
      db: db(),
      workspaceId: workspace.id,
      payload: {},
      log: (message: string, fields?: unknown) => logged.push([message, fields]),
    } as never);

    expect(logged).toEqual([['classification skipped', { reason: 'unconfigured' }]]);
    expect(await countJobs(db(), { workspaceId: workspace.id, state: 'failed' })).toBe(0);
  });
});

describe('classification never alters a deterministic metric', () => {
  it('leaves cycle time, churn, and size unchanged when a work type is re-classified', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedClassifiablePullRequest(workspaceId, repositoryId, author.id);
    const deterministic = () =>
      db().query(
        `SELECT cycle_time_seconds, new_code_lines, refactor_lines, rework_lines, additions,
                deletions, size_bucket
           FROM pr_analysis`,
      );

    const first = new FakeProvider(classifiedAs('bug_fix'));
    await startClassificationBatch(db(), workspaceId, { provider: first });
    await collectClassificationBatch(db(), workspaceId, 'batch-1', { provider: first });
    const before = await deterministic();

    // A new revision would re-run it; force eligibility the same way a prompt change would.
    await db().query("UPDATE pr_classifications SET classification_version = 'v0'");
    const second = new FakeProvider(classifiedAs('refactor'));
    await startClassificationBatch(db(), workspaceId, { provider: second });
    await collectClassificationBatch(db(), workspaceId, 'batch-1', { provider: second });

    const { rows } = await db().query<{ work_type: string }>(
      'SELECT work_type FROM pr_classifications',
    );
    expect(rows[0]!.work_type).toBe('refactor');
    expect((await deterministic()).rows).toEqual(before.rows);
  });
});

describe('bounds and corrections', () => {
  it('pauses rather than failing when the spend bound would be exceeded', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedClassifiablePullRequest(workspaceId, repositoryId, author.id);
    await saveClassificationSettings(db(), workspaceId, {
      spendBoundCents: 0,
      spendConsumedCents: 0,
    });
    const provider = new FakeProvider(classifiedAs('feature'));

    const outcome = await startClassificationBatch(db(), workspaceId, { provider });

    expect(outcome.enqueued).toBe(0);
    expect(outcome.pausedReason).toContain('spend bound');
    expect(provider.batches).toBe(0);
    // The reason is visible to owners.
    expect((await classificationState(db(), workspaceId)).pausedReason).toContain('spend bound');
  });

  it('preserves an owner correction across a bulk re-run', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    const pr = await seedClassifiablePullRequest(workspaceId, repositoryId, author.id);
    const owner = await seedUser(db(), { login: 'owner' });
    const provider = new FakeProvider(classifiedAs('chore'));
    await startClassificationBatch(db(), workspaceId, { provider });
    await collectClassificationBatch(db(), workspaceId, 'batch-1', { provider });

    await correctClassification(db(), workspaceId, pr.id, 'feature', owner.id);

    // A bulk re-run at a new revision must not reach it at all.
    await db().query("UPDATE pr_classifications SET classification_version = 'v0'");
    expect(await listEligible(db(), workspaceId)).toHaveLength(0);

    const { rows } = await db().query<{ work_type: string; human_corrected: boolean }>(
      'SELECT work_type, human_corrected FROM pr_classifications',
    );
    expect(rows[0]).toMatchObject({ work_type: 'feature', human_corrected: true });
  });
});

describe('mix-of-work ratios', () => {
  it('computes over the classified subset and reports the unclassified count', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    const scope = workspaceScope(db(), workspaceId);
    const classified: string[] = [];
    for (const type of ['bug_fix', 'feature', 'feature', 'chore']) {
      const pr = await seedClassifiablePullRequest(workspaceId, repositoryId, author.id, {
        title: `${type} change`,
      });
      classified.push(pr.id);
      await db().query(
        `INSERT INTO pr_classifications
           (workspace_id, pull_request_id, status, work_type, confidence, content_hash,
            classification_version)
         VALUES ($1,$2,'classified',$3,0.9,$4,'v1')`,
        [workspaceId, pr.id, type, `hash-${pr.id}`],
      );
    }
    // Two more with no classification at all.
    await seedClassifiablePullRequest(workspaceId, repositoryId, author.id);
    await seedClassifiablePullRequest(workspaceId, repositoryId, author.id);

    const [bucket] = await workMixSeries(
      scope,
      { period: { start: BASE_TIME, end: at(24), label: 'a day' }, repositoryIds: [repositoryId] },
      { granularity: 'day' },
    );

    expect(bucket!.classified).toBe(4);
    expect(bucket!.unclassified).toBe(2);
    expect(bucket!.defectRatio).toBeCloseTo(0.25, 3);
    expect(bucket!.innovationRatio).toBeCloseTo(0.5, 3);
  });

  it('leaves both ratios absent when a bucket has nothing classified', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    const scope = workspaceScope(db(), workspaceId);
    await seedClassifiablePullRequest(workspaceId, repositoryId, author.id);

    const [bucket] = await workMixSeries(
      scope,
      { period: { start: BASE_TIME, end: at(24), label: 'a day' }, repositoryIds: [repositoryId] },
      { granularity: 'day' },
    );

    expect(bucket!.classified).toBe(0);
    expect(bucket!.defectRatio).toBeNull();
    expect(bucket!.innovationRatio).toBeNull();
  });

  it('treats a below-threshold classification as unclassified for the ratios', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    const scope = workspaceScope(db(), workspaceId);
    const pr = await seedClassifiablePullRequest(workspaceId, repositoryId, author.id);
    await db().query(
      `INSERT INTO pr_classifications
         (workspace_id, pull_request_id, status, work_type, confidence, content_hash,
          classification_version)
       VALUES ($1,$2,'classified','bug_fix',0.2,'hash','v1')`,
      [workspaceId, pr.id],
    );

    const [bucket] = await workMixSeries(
      scope,
      { period: { start: BASE_TIME, end: at(24), label: 'a day' }, repositoryIds: [repositoryId] },
      { granularity: 'day', confidenceThreshold: 0.6 },
    );

    expect(bucket!.classified).toBe(0);
    expect(bucket!.unclassified).toBe(1);
    // It is still stored and still visible on the pull request itself.
    const stored = await db().query('SELECT confidence FROM pr_classifications');
    expect(stored.rows).toHaveLength(1);
  });
});

/**
 * design.md D6: the provider SDK is a worker-side dependency. The read surfaces and the metric
 * layer must keep working with it absent, and the way to guarantee that is for them never to
 * import it.
 */
describe('the provider dependency is confined to the worker', () => {
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((entry) => {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) return sourceFiles(path);
      return path.endsWith('.ts') || path.endsWith('.tsx') ? [path] : [];
    });
  }

  it('is imported by no file under app/ or src/analysis/', () => {
    const offenders = [...sourceFiles('app'), ...sourceFiles('src/analysis')].filter((file) =>
      /@anthropic-ai\/sdk/.test(readFileSync(file, 'utf8')),
    );
    expect(offenders).toEqual([]);
  });

  /**
   * The SDK moved below the classification layer when the provider seam was introduced: the
   * classification modules no longer name a vendor at all, which is the property that lets the
   * same code run on the OpenAI-compatible gateway (design D2).
   */
  it('is imported by no module in the classification layer', () => {
    const importers = sourceFiles('src/classification').filter((file) =>
      /@anthropic-ai\/sdk/.test(readFileSync(file, 'utf8')),
    );
    expect(importers).toEqual([]);
  });
});

/**
 * The run lifecycle classification did not have (design D11).
 *
 * Insights gained a claim after a first real run produced nothing and consumed most of a spend
 * bound; classification carried the same defect unfixed until the lifecycle moved below both
 * features. These are the two things that were wrong.
 */
describe('a run in flight', () => {
  it('is not submitted a second time while its batch is outstanding', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedClassifiablePullRequest(workspaceId, repositoryId, author.id);
    const provider = new FakeProvider(classifiedAs('bug_fix'));

    const first = await startClassificationBatch(db(), workspaceId, { provider });
    expect(first.enqueued).toBe(1);

    // The batch has not been collected. Before the claim, this pass re-submitted the same pull
    // request and paid for it twice.
    const second = await startClassificationBatch(db(), workspaceId, { provider });
    expect(second.enqueued).toBe(0);
    expect(provider.batches).toBe(1);
  });

  it('becomes eligible again once its claim is older than the run TTL', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedClassifiablePullRequest(workspaceId, repositoryId, author.id);
    const provider = new FakeProvider(classifiedAs('bug_fix'));
    await startClassificationBatch(db(), workspaceId, { provider });

    // A batch that never returns must not strand its pull requests permanently.
    await db().query(`UPDATE pr_classifications SET dispatched_at = $1 WHERE status = 'pending'`, [
      new Date(Date.now() - BATCH_RUN_TTL_MS - 60_000),
    ]);

    expect(await listEligible(db(), workspaceId)).toHaveLength(1);
  });

  it('gives the claim back immediately when the dispatch throws', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedClassifiablePullRequest(workspaceId, repositoryId, author.id);
    const broken: AiProvider = {
      name: 'broken',
      model: 'fake-model',
      dispatch: 'batch',
      run: async () => {
        throw new Error('provider unreachable');
      },
    };

    await expect(startClassificationBatch(db(), workspaceId, { provider: broken })).rejects.toThrow(
      'provider unreachable',
    );

    // Nothing was dispatched, so nothing is owed: eligible now, not in 26 hours.
    expect(await listEligible(db(), workspaceId)).toHaveLength(1);
  });
});

describe('collecting a batch', () => {
  it('records a result whose pull request changed after dispatch, rather than charging for it and dropping it', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    const pr = await seedClassifiablePullRequest(workspaceId, repositoryId, author.id);
    const provider = new FakeProvider(classifiedAs('refactor'));

    const started = await startClassificationBatch(db(), workspaceId, { provider });
    expect(started.batchId).not.toBeNull();

    // The pull request's content changes while the batch is in flight, so its hash no longer
    // matches the one the run was built from.
    await db().query('UPDATE pull_requests SET title = $2 WHERE id = $1', [
      pr.id,
      'a completely different title',
    ]);

    const collected = await collectClassificationBatch(db(), workspaceId, started.batchId!, {
      provider,
    });

    // Paid for and recorded, against the claim the dispatch left behind — not silently dropped.
    expect(collected.dropped).toBe(0);
    expect(collected.classified).toBe(1);
    const { rows } = await db().query<{ status: string; work_type: string | null }>(
      'SELECT status, work_type FROM pr_classifications',
    );
    expect(rows[0]!.status).toBe('classified');
    expect(rows[0]!.work_type).toBe('refactor');
  });
});
