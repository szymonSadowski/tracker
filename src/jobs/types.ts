/** Job types and their payloads. One place to look for what the worker can be asked to do. */

export const JOB_TYPES = [
  'repository.backfill',
  'repository.history_sync',
  'repository.incremental_sync',
  'repository.file_fill_in',
  'repository.commit_sync',
  'repository.reprocess',
  'workspace.schedule_syncs',
  'pull_request.analyze',
  'workspace.recompute_analysis',
  'workspace.classify_pull_requests',
  'workspace.generate_insights',
  'workspace.collect_ai_run',
  // Retired in favour of `workspace.collect_ai_run`, and kept only so rows already queued when
  // that landed still find a handler. Nothing enqueues them.
  'workspace.collect_classifications',
  'workspace.collect_insights',
  'installation.reconcile_repositories',
] as const;

export type JobType = (typeof JOB_TYPES)[number];

export interface JobPayloads {
  'repository.backfill': { repositoryId: string; windowStart?: string };
  /** `from: null` means all available history (design.md D4). */
  'repository.history_sync': { repositoryId: string; from: string | null };
  'repository.incremental_sync': { repositoryId: string; reason?: 'schedule' | 'on_demand' };
  /** Fills file, comment, and commit-statistic data for already-ingested pull requests. */
  'repository.file_fill_in': { repositoryId: string };
  /** `since`/`until` bound the default-branch history window; `cursor` resumes a paged walk. */
  'repository.commit_sync': {
    repositoryId: string;
    since?: string;
    until?: string;
    cursor?: string | null;
  };
  'repository.reprocess': { repositoryId: string };
  'workspace.schedule_syncs': Record<string, never>;
  'pull_request.analyze': { pullRequestId: string };
  'workspace.recompute_analysis': {
    repositoryId?: string;
    mergedAfter?: string;
    mergedBefore?: string;
  };
  /** Enqueue a classification batch for the workspace's eligible pull requests. */
  'workspace.classify_pull_requests': Record<string, never>;
  /**
   * Deliver a run the provider accepted but had not answered — one job type for both features,
   * because whether a provider defers is a property of the provider and not of the feature.
   * `token` is the provider's own name for the run and is opaque here.
   */
  /**
   * `poll` is which attempt in the chain this is, and it exists to keep the job's dedupe key
   * changing. A key held by the running job collapses the successor it enqueues (see
   * `enqueueCollect`), which silently ended every poll chain after one attempt.
   */
  'workspace.collect_ai_run': {
    feature: 'insights' | 'classification';
    token: string;
    poll?: number;
  };
  /** Retired; see the note in JOB_TYPES. Payload kept so a queued row still parses. */
  'workspace.collect_classifications': { batchId: string };
  /**
   * Generate insights for one chunk of the pull requests someone asked about, re-enqueueing while
   * requested work remains (design D8). Diffs are fetched inside the job and never persisted
   * (design D7).
   *
   * `pullRequestIds` is what a member's request names; nothing enqueues this on a timer any more
   * (design D12). Absent means every eligible pull request, which is left for a deliberate bulk
   * re-run after a revision bump. `requestedBy` is carried so the per-member rate limit can be
   * measured against the queue itself rather than against a table invented for it.
   */
  'workspace.generate_insights': { pullRequestIds?: string[]; requestedBy?: string };
  /** Retired; see the note in JOB_TYPES. Payload kept so a queued row still parses. */
  'workspace.collect_insights': { batchId: string };
  'installation.reconcile_repositories': { installationId: string };
}

export type JobState = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface JobRecord<T extends JobType = JobType> {
  id: string;
  workspaceId: string;
  type: T;
  payload: JobPayloads[T];
  state: JobState;
  attempts: number;
  maxAttempts: number;
  priority: number;
  runAfter: Date;
  lockedAt: Date | null;
  lockedBy: string | null;
  lastError: string | null;
  dedupeKey: string | null;
  createdAt: Date;
  finishedAt: Date | null;
}
