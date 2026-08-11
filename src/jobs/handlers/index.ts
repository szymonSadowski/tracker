/** The job types this deployment can execute. Every handler lives behind one entry here. */
import { analyzePullRequest, recomputeAnalysis } from '../../analysis/service';
import {
  collectClassificationBatch,
  startClassificationBatch,
  CLASSIFICATION_JOB_PRIORITY,
} from '../../classification/service';
import { loadClassificationSettings } from '../../classification/store';
import { resolveProvider } from '../../ai/resolve';
import { collectInsights, generateInsights } from '../../insights/service';
import { enqueue } from '../queue';
import { gitHubContextForWorkspace, tokenProvider } from '../../github/context';
import { GitHubAuthError } from '../../github/http';
import { runBackfill } from '../../ingest/backfill';
import { enqueueWorkspaceCommitSyncs, runDefaultBranchCommitSync } from '../../ingest/commits';
import { enqueueWorkspaceFileFillIn, runFileFillIn } from '../../ingest/file-fill-in';
import { runHistorySync } from '../../ingest/history';
import { enqueueWorkspaceSyncs, runIncrementalSync } from '../../ingest/incremental';
import { reprocessFromRaw } from '../../ingest/reprocess';
import { markInstallationNeedsAttention, reconcileRepositories } from '../../installations/service';
import { findInstallationByWorkspace } from '../../installations/store';
import { GitHubInstallationGateway, toRepositoryInput } from '../../installations/github-sync';
import { loadConfig, syncDefaults } from '../../config/env';
import { PermanentError } from '../errors';
import type { HandlerRegistry, JobContext } from '../worker';

/**
 * Credentials GitHub rejects are an installation-level problem, not a job-level one: park the
 * installation for its owners to reconnect and stop scheduling work that can only fail
 * (spec: github-app-installation).
 */
async function withInstallationHealth<T>(
  ctx: Pick<JobContext, 'db' | 'workspaceId'>,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof GitHubAuthError) {
      const installation = await findInstallationByWorkspace(ctx.db, ctx.workspaceId);
      if (installation) tokenProvider().invalidate(installation.githubInstallationId);
      await markInstallationNeedsAttention(ctx.db, ctx.workspaceId, error.message);
      throw new PermanentError(`Installation needs attention: ${error.message}`, { cause: error });
    }
    throw error;
  }
}

/**
 * What a handler needs that it cannot get from the database.
 *
 * The AI handlers are the composition point of provider resolution, installation health, diff
 * retrieval and generation, and they were the only layer with no seam a test could enter: every
 * dependency was called by identity, so exercising one branch needed a database, a network and an
 * environment at once. Three of them were executed by no test at all.
 *
 * Injecting the two that reach outside — which provider is configured, and a GitHub client for a
 * workspace — is enough: everything else a handler touches is already the database, and the
 * services below already take their dependencies as arguments.
 */
export interface HandlerDeps {
  resolveProvider: typeof resolveProvider;
  gitHubContextForWorkspace: typeof gitHubContextForWorkspace;
}

const REAL_DEPS: HandlerDeps = { resolveProvider, gitHubContextForWorkspace };

/** The registry, over a given set of dependencies. */
export function createHandlers(deps: HandlerDeps = REAL_DEPS): HandlerRegistry {
  return {

    'repository.backfill': async (ctx) => {
      await withInstallationHealth(ctx, async () => {
        const github = await deps.gitHubContextForWorkspace(ctx.db, ctx.workspaceId);
        const outcome = await runBackfill(
          ctx.db,
          { workspaceId: ctx.workspaceId, repositoryId: ctx.payload.repositoryId },
          {
            graphql: github.graphql,
            rateLimit: github.rateLimit,
            backfillWindowDays: github.sync.backfillWindowDays,
          },
        );
        ctx.log('backfill run', { ...outcome, repositoryId: ctx.payload.repositoryId });
      });
    },

    'repository.history_sync': async (ctx) => {
      await withInstallationHealth(ctx, async () => {
        const github = await deps.gitHubContextForWorkspace(ctx.db, ctx.workspaceId);
        const outcome = await runHistorySync(
          ctx.db,
          {
            workspaceId: ctx.workspaceId,
            repositoryId: ctx.payload.repositoryId,
            from: ctx.payload.from ? new Date(ctx.payload.from) : null,
          },
          {
            graphql: github.graphql,
            rateLimit: github.rateLimit,
            pagesPerRun: github.sync.historyPagesPerRun,
          },
        );
        ctx.log('history sync run', { ...outcome, repositoryId: ctx.payload.repositoryId });
      });
    },

    'repository.incremental_sync': async (ctx) => {
      await withInstallationHealth(ctx, async () => {
        const github = await deps.gitHubContextForWorkspace(ctx.db, ctx.workspaceId);
        const outcome = await runIncrementalSync(
          ctx.db,
          { workspaceId: ctx.workspaceId, repositoryId: ctx.payload.repositoryId },
          {
            rest: github.rest,
            rateLimit: github.rateLimit,
            overlapMinutes: github.sync.syncOverlapMinutes,
          },
        );
        ctx.log('incremental sync', {
          pullRequests: outcome.pullRequests,
          repositoryId: ctx.payload.repositoryId,
        });
      });
    },

    'repository.file_fill_in': async (ctx) => {
      await withInstallationHealth(ctx, async () => {
        const github = await deps.gitHubContextForWorkspace(ctx.db, ctx.workspaceId);
        const outcome = await runFileFillIn(
          ctx.db,
          { workspaceId: ctx.workspaceId, repositoryId: ctx.payload.repositoryId },
          { graphql: github.graphql, rest: github.rest, rateLimit: github.rateLimit },
        );
        ctx.log('file fill-in', { ...outcome, repositoryId: ctx.payload.repositoryId });
      });
    },

    'repository.commit_sync': async (ctx) => {
      await withInstallationHealth(ctx, async () => {
        const github = await deps.gitHubContextForWorkspace(ctx.db, ctx.workspaceId);
        const since = ctx.payload.since
          ? new Date(ctx.payload.since)
          : new Date(Date.now() - github.sync.backfillWindowDays * 24 * 3600_000);
        const outcome = await runDefaultBranchCommitSync(
          ctx.db,
          {
            workspaceId: ctx.workspaceId,
            repositoryId: ctx.payload.repositoryId,
            since,
            until: ctx.payload.until ? new Date(ctx.payload.until) : undefined,
            cursor: ctx.payload.cursor ?? null,
          },
          { graphql: github.graphql, rateLimit: github.rateLimit },
        );
        ctx.log('default-branch commit sync', {
          ...outcome,
          repositoryId: ctx.payload.repositoryId,
        });
      });
    },

    'workspace.schedule_syncs': async (ctx) => {
      const enqueued = await enqueueWorkspaceSyncs(ctx.db, ctx.workspaceId);
      // Commit activity and the file fill-in ride the same schedule at lower priority, so neither
      // can delay a repository's incremental sync (spec: "The fill-in pass competes with sync").
      const commitSyncs = await enqueueWorkspaceCommitSyncs(ctx.db, ctx.workspaceId, {
        windowDays: syncDefaults().backfillWindowDays,
      });
      const fillIns = await enqueueWorkspaceFileFillIn(ctx.db, ctx.workspaceId);
      /**
       * Classification rides the same schedule, behind everything above, and only for a workspace
       * that turned it on — off means no provider call at all. The dedupe key collapses a backlog
       * into one pending job per workspace, so a schedule that fires while the previous run is still
       * working adds nothing.
       *
       * **Insights are deliberately absent here.** Sweeping the backlog was the wrong unit of work:
       * it made the spend bound a backlog budget, and it spent on hundreds of pull requests nobody
       * would look at to produce a glance value for the handful someone would. A pull request is
       * analyzed because a member asked for it (design D12, spec: "Insights are generated on
       * request, never swept").
       */
      const classifications = (await loadClassificationSettings(ctx.db, ctx.workspaceId)).enabled
        ? await enqueue(ctx.db, {
            workspaceId: ctx.workspaceId,
            type: 'workspace.classify_pull_requests',
            payload: {},
            dedupeKey: `classification:${ctx.workspaceId}`,
            priority: CLASSIFICATION_JOB_PRIORITY,
          })
        : undefined;
      ctx.log('workspace syncs enqueued', {
        enqueued,
        commitSyncs,
        fillIns,
        classifications: classifications ? 1 : 0,
      });
    },

    'repository.reprocess': async (ctx) => {
      const outcome = await reprocessFromRaw(ctx.db, {
        workspaceId: ctx.workspaceId,
        repositoryId: ctx.payload.repositoryId,
      });
      ctx.log('reprocessed from raw', { ...outcome });
    },

    'pull_request.analyze': async (ctx) => {
      await ctx.db.transaction(async (tx) => {
        await analyzePullRequest(tx, ctx.payload.pullRequestId);
      });
    },

    'workspace.recompute_analysis': async (ctx) => {
      const outcome = await recomputeAnalysis(ctx.db, {
        workspaceId: ctx.workspaceId,
        repositoryId: ctx.payload.repositoryId,
        mergedAfter: ctx.payload.mergedAfter ? new Date(ctx.payload.mergedAfter) : undefined,
        mergedBefore: ctx.payload.mergedBefore ? new Date(ctx.payload.mergedBefore) : undefined,
      });
      ctx.log('analysis recomputed', { ...outcome });
    },

    /**
     * Classification runs at the lowest priority in the queue and never blocks anything. A provider
     * that is unreachable leaves the pull requests unclassified and eligible for a later run — the
     * job fails, the queue retries it, and no deterministic metric is affected either way.
     *
     * No provider configured is a different thing entirely: a normal early return with a reason, so
     * an unconfigured deployment produces no failing jobs and no retry churn (design D4).
     */
    'workspace.classify_pull_requests': async (ctx) => {
      const provider = deps.resolveProvider('classification');
      if (!provider) return ctx.log('classification skipped', { reason: 'unconfigured' });
      const outcome = await startClassificationBatch(ctx.db, ctx.workspaceId, { provider });
      ctx.log('classification run', { ...outcome, provider: provider.name, model: provider.model });
    },


    /**
     * Insight generation runs below classification, which runs below ingestion. It is the only job
     * that sends source code anywhere, so every gate above it — the workspace switch, the spend
     * bound, the rate limit threshold — is checked before a diff is fetched (design D7, D8).
     *
     * It is enqueued by a member asking for a pull request to be analyzed, never by the schedule
     * (design D12). The payload names what was asked about.
     */
    'workspace.generate_insights': async (ctx) => {
      const provider = deps.resolveProvider('insights');
      if (!provider) return ctx.log('insights skipped', { reason: 'unconfigured' });
      await withInstallationHealth(ctx, async () => {
        const github = await deps.gitHubContextForWorkspace(ctx.db, ctx.workspaceId);
        const outcome = await generateInsights(
          ctx.db,
          ctx.workspaceId,
          { provider, rest: github.rest, rateLimit: github.rateLimit },
          { pullRequestIds: ctx.payload.pullRequestIds },
        );
        ctx.log('insight run', { ...outcome, provider: provider.name, model: provider.model });
      });
    },

    /**
     * Deliver a run the provider accepted but had not answered — one handler for both features.
     * Which feature's results these are is in the payload; whether a provider defers at all is the
     * provider's business, and no longer visible as a second job type per feature.
     */
    'workspace.collect_ai_run': async (ctx) => {
      const { feature, token, poll } = ctx.payload;
      const provider = deps.resolveProvider(feature);
      if (!provider) return ctx.log('collect skipped', { reason: 'unconfigured', feature });
      const outcome =
        feature === 'insights'
          ? await collectInsights(ctx.db, ctx.workspaceId, token, { provider, poll })
          : await collectClassificationBatch(ctx.db, ctx.workspaceId, token, { provider, poll });
      ctx.log('run collected', { ...outcome, feature, token, poll: poll ?? 0 });
    },

    /*
     * The two retired collect types, kept only so a row queued before they were replaced still finds
     * a handler rather than failing permanently. Nothing enqueues them.
     */
    'workspace.collect_classifications': async (ctx) => {
      const provider = deps.resolveProvider('classification');
      if (!provider) return ctx.log('classification collect skipped', { reason: 'unconfigured' });
      const outcome = await collectClassificationBatch(ctx.db, ctx.workspaceId, ctx.payload.batchId, {
        provider,
      });
      ctx.log('classifications collected', { ...outcome, batchId: ctx.payload.batchId });
    },

    'workspace.collect_insights': async (ctx) => {
      const provider = deps.resolveProvider('insights');
      if (!provider) return ctx.log('insight collect skipped', { reason: 'unconfigured' });
      const outcome = await collectInsights(ctx.db, ctx.workspaceId, ctx.payload.batchId, {
        provider,
      });
      ctx.log('insights collected', { ...outcome, batchId: ctx.payload.batchId });
    },

    'installation.reconcile_repositories': async (ctx) => {
      await withInstallationHealth(ctx, async () => {
        const installation = await findInstallationByWorkspace(ctx.db, ctx.workspaceId);
        if (!installation) throw new PermanentError('No installation for workspace');
        const config = loadConfig();
        const gateway = new GitHubInstallationGateway(tokenProvider(), config.github.apiBaseUrl);
        const repositories = await gateway.listRepositories(installation.githubInstallationId);
        const result = await reconcileRepositories(
          ctx.db,
          ctx.workspaceId,
          repositories.map(toRepositoryInput),
        );
        ctx.log('repository selection reconciled', {
          added: result.added.length,
          removed: result.removed.length,
        });
      });
    },
  };
}

/** The registry this deployment runs. */
export const handlers: HandlerRegistry = createHandlers();
