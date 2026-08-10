/**
 * Insight storage: the band mapping, the hash, and eligibility (spec: pr-insights "Insights are
 * versioned and content-addressed", design D6, D7).
 *
 * The property that matters most here is negative: deciding whether a pull request needs a new
 * insight must never touch a diff.
 */
import { describe, expect, it } from 'vitest';
import { databaseFixture } from '../helpers/db';
import {
  at,
  seedCommit,
  seedContributor,
  seedFile,
  seedPullRequest,
  seedRepository,
  seedUser,
  seedWorkspace,
} from '../helpers/factories';
import {
  bandForScore,
  insightContentHash,
  insightVersion,
  isComplexityScore,
  MAX_COMPLEXITY_SCORE,
  MIN_COMPLEXITY_SCORE,
  type InsightInput,
} from '../../src/insights/model';
import {
  listEligible,
  loadInsightSettings,
  overrideComplexity,
  recordInsight,
  insightState,
  saveInsightSettings,
} from '../../src/insights/store';
import { aiDefaults } from '../../src/config/env';

const db = databaseFixture();

const BASE_INPUT: InsightInput = {
  pullRequestId: 'a',
  repositoryId: 'r',
  owner: 'acme',
  repo: 'tracker',
  number: 1,
  title: 'Add limiter',
  body: 'text',
  commitMessages: ['one'],
  changedPaths: ['b.ts', 'a.ts'],
  commitOids: ['sha2', 'sha1'],
};

async function scenario() {
  const workspace = await seedWorkspace(db());
  const repository = await seedRepository(db(), workspace.id);
  const author = await seedContributor(db(), workspace.id, { login: 'ada' });
  await saveInsightSettings(db(), workspace.id, { enabled: true });
  return { workspaceId: workspace.id, repositoryId: repository.id, author };
}

async function seedInsightablePullRequest(
  workspaceId: string,
  repositoryId: string,
  authorContributorId: string,
  overrides: { title?: string } = {},
) {
  const pr = await seedPullRequest(db(), {
    workspaceId,
    repositoryId,
    authorContributorId,
    title: overrides.title ?? 'Fix the rate limiter',
    body: 'Corrects an off-by-one in the token bucket.',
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
  return pr;
}

describe('the band follows the score', () => {
  it('maps every score by the fixed mapping, and only scores in range are scores', () => {
    expect([1, 2, 3, 4, 5].map(bandForScore)).toEqual(['low', 'low', 'medium', 'high', 'high']);
    // The same score always yields the same band.
    expect(bandForScore(3)).toBe(bandForScore(3));

    expect(isComplexityScore(MIN_COMPLEXITY_SCORE)).toBe(true);
    expect(isComplexityScore(MAX_COMPLEXITY_SCORE)).toBe(true);
    expect(isComplexityScore(0)).toBe(false);
    expect(isComplexityScore(6)).toBe(false);
    expect(isComplexityScore(2.5)).toBe(false);
    expect(isComplexityScore('3')).toBe(false);
  });
});

describe('the insight hash', () => {
  it('changes when the commits change, because the diff changes with them', () => {
    expect(insightContentHash({ ...BASE_INPUT, commitOids: ['sha1', 'sha3'] })).not.toBe(
      insightContentHash(BASE_INPUT),
    );
    // Order is an artefact of the query, not part of the identity.
    expect(insightContentHash({ ...BASE_INPUT, commitOids: ['sha1', 'sha2'] })).toBe(
      insightContentHash(BASE_INPUT),
    );
  });

  it('ignores fields the insight does not read', () => {
    expect(insightContentHash({ ...BASE_INPUT, number: 999 })).toBe(insightContentHash(BASE_INPUT));
    expect(insightContentHash({ ...BASE_INPUT, repositoryId: 'other' })).toBe(
      insightContentHash(BASE_INPUT),
    );
    expect(insightContentHash({ ...BASE_INPUT, title: 'Other' })).not.toBe(
      insightContentHash(BASE_INPUT),
    );
  });
});

describe('eligibility', () => {
  it('is decided from stored data alone, without fetching a diff', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedInsightablePullRequest(workspaceId, repositoryId, author.id);

    // `listEligible` is given no GitHub client at all — it cannot fetch a diff even in principle,
    // which is the point (spec: "Staleness is determined without retrieving the diff").
    const eligible = await listEligible(db(), workspaceId);

    expect(eligible).toHaveLength(1);
    expect(eligible[0]).toMatchObject({ owner: 'acme', title: 'Fix the rate limiter' });
    expect(eligible[0]!.commitOids).toHaveLength(1);
  });

  it('drops a pull request whose insight is current, and keeps one whose inputs changed', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    const pr = await seedInsightablePullRequest(workspaceId, repositoryId, author.id);
    const [input] = await listEligible(db(), workspaceId);

    await recordInsight(db(), workspaceId, input!, {
      status: 'insighted',
      score: 3,
      description: 'Corrects an off-by-one.',
      rationale: 'One small change to one file.',
      diffTruncated: false,
    });
    expect(await listEligible(db(), workspaceId)).toHaveLength(0);

    await db().query('UPDATE pull_requests SET title = $2 WHERE id = $1', [pr.id, 'Different']);
    expect(await listEligible(db(), workspaceId)).toHaveLength(1);
  });

  it('makes a re-pushed pull request eligible again', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    const pr = await seedInsightablePullRequest(workspaceId, repositoryId, author.id);
    const [input] = await listEligible(db(), workspaceId);
    await recordInsight(db(), workspaceId, input!, {
      status: 'insighted',
      score: 2,
      description: 'x',
      rationale: 'y',
      diffTruncated: false,
    });

    // A force-push replaces the commits; the oids change and so does the diff.
    await seedCommit(db(), { workspaceId, pullRequestId: pr.id, committedAt: at(3) });

    expect(await listEligible(db(), workspaceId)).toHaveLength(1);
  });

  it('makes every row eligible when the revision moves', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedInsightablePullRequest(workspaceId, repositoryId, author.id);
    const [input] = await listEligible(db(), workspaceId);
    await recordInsight(db(), workspaceId, input!, {
      status: 'insighted',
      score: 4,
      description: 'x',
      rationale: 'y',
      diffTruncated: false,
    });
    expect(await listEligible(db(), workspaceId)).toHaveLength(0);

    await db().query("UPDATE pr_insights SET insight_version = 'v0:old-model'");

    expect(await listEligible(db(), workspaceId)).toHaveLength(1);
  });

  it('never reaches a human-corrected pull request', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    const pr = await seedInsightablePullRequest(workspaceId, repositoryId, author.id);
    const owner = await seedUser(db(), { login: 'owner' });

    await overrideComplexity(db(), workspaceId, pr.id, 5, owner.id);

    // Not even a revision bump reaches it.
    await db().query("UPDATE pr_insights SET insight_version = 'v0:old-model'");
    expect(await listEligible(db(), workspaceId)).toHaveLength(0);

    const { rows } = await db().query<{ complexity_score: number; complexity_band: string }>(
      'SELECT complexity_score, complexity_band FROM pr_insights',
    );
    // The band is recomputed from the corrected score by the same fixed mapping.
    expect(rows[0]).toEqual({ complexity_score: 5, complexity_band: 'high' });
  });
});

describe('the write', () => {
  it('derives the band and stores no band for a failure', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedInsightablePullRequest(workspaceId, repositoryId, author.id);
    const [input] = await listEligible(db(), workspaceId);

    await recordInsight(db(), workspaceId, input!, {
      status: 'failed',
      reason: 'Model returned a score outside 1 to 5',
    });

    const { rows } = await db().query<{
      status: string;
      complexity_score: number | null;
      complexity_band: string | null;
      description: string | null;
    }>('SELECT status, complexity_score, complexity_band, description FROM pr_insights');
    expect(rows[0]).toEqual({
      status: 'failed',
      complexity_score: null,
      complexity_band: null,
      description: null,
    });
  });

  it('records the revision it was produced at', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedInsightablePullRequest(workspaceId, repositoryId, author.id);
    const [input] = await listEligible(db(), workspaceId);

    await recordInsight(db(), workspaceId, input!, {
      status: 'insighted',
      score: 1,
      description: 'x',
      rationale: 'y',
      diffTruncated: true,
    });

    const { rows } = await db().query<{ insight_version: string; diff_truncated: boolean }>(
      'SELECT insight_version, diff_truncated FROM pr_insights',
    );
    expect(rows[0]).toEqual({ insight_version: insightVersion(), diff_truncated: true });
  });
});

/**
 * The spend bound is a deployment decision, not a workspace one — an operator knows what the
 * provider costs; an owner would be guessing. A workspace that has never set one is still bounded.
 */
describe('the spend bound', () => {
  it('falls back to the deployment default when the workspace has none', async () => {
    const workspace = await seedWorkspace(db());

    // No row at all.
    const fresh = await loadInsightSettings(db(), workspace.id);
    expect(fresh.spendBoundCents).toBeNull();
    expect(fresh.effectiveSpendBoundCents).toBe(aiDefaults().insightSpendBoundCents);
    expect(fresh.effectiveSpendBoundCents).toBeGreaterThan(0);

    // A row that stores no bound of its own.
    await saveInsightSettings(db(), workspace.id, { enabled: true });
    const stored = await loadInsightSettings(db(), workspace.id);
    expect(stored.spendBoundCents).toBeNull();
    expect(stored.effectiveSpendBoundCents).toBe(aiDefaults().insightSpendBoundCents);
  });

  it('ignores a stale per-workspace bound rather than letting it trap the workspace', async () => {
    const workspace = await seedWorkspace(db());

    // A leftover from when the settings page exposed a numeric field. Nothing can set one now,
    // and one set below a chunk's estimate would pause every pass forever.
    await saveInsightSettings(db(), workspace.id, { enabled: true, spendBoundCents: 2 });

    const settings = await loadInsightSettings(db(), workspace.id);
    expect(settings.effectiveSpendBoundCents).toBe(aiDefaults().insightSpendBoundCents);
    expect(settings.effectiveSpendBoundCents).toBeGreaterThan(2);
  });
});

describe('what an owner is shown', () => {
  it('reports the provider as unconfigured, distinctly from being turned off', async () => {
    const { workspaceId, repositoryId, author } = await scenario();
    await seedInsightablePullRequest(workspaceId, repositoryId, author.id);

    const state = await insightState(db(), workspaceId);

    expect(state.availability).toBe('unconfigured');
    expect(state.provider).toEqual({ state: 'unconfigured' });
    // Pending counts runs in flight, not pull requests nobody has asked about. Under a
    // request-driven trigger the backlog is not a queue (design D12).
    expect(state).toMatchObject({ insighted: 0, failed: 0, pending: 0, version: insightVersion() });
    expect(state.canRequest).toBe(false);
  });
});
