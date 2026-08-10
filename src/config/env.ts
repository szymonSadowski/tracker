/**
 * Configuration and secret loading.
 *
 * Everything the application needs from the environment is read here, once, so that a missing
 * secret fails at startup with a named variable rather than at the first GitHub request.
 */

function optional(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value === '' ? undefined : value;
}

function required(name: string): string {
  const value = optional(name);
  if (value === undefined) {
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

function integer(name: string, fallback: number): number {
  const value = optional(name);
  if (value === undefined) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed)) throw new Error(`Environment variable ${name} must be an integer`);
  return parsed;
}

/** For values a whole number cannot express — provider prices, which are cents per million. */
function decimal(name: string, fallback: number): number {
  const value = optional(name);
  if (value === undefined) return fallback;
  const parsed = Number.parseFloat(value);
  if (Number.isNaN(parsed)) throw new Error(`Environment variable ${name} must be a number`);
  return parsed;
}

/**
 * A GitHub App private key may be supplied PEM-encoded directly or base64-encoded, because a
 * multi-line PEM is awkward to carry through most secret stores.
 */
function normalizePrivateKey(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes('BEGIN')) return trimmed.replace(/\\n/g, '\n');
  return Buffer.from(trimmed, 'base64').toString('utf8');
}

export interface GitHubAppConfig {
  appId: string;
  privateKey: string;
  clientId: string;
  clientSecret: string;
  /** Reserved for the deferred webhook path (design.md D3); unset in this change. */
  webhookSecret: string | undefined;
  apiBaseUrl: string;
  graphqlUrl: string;
  appSlug: string | undefined;
}

export interface SyncConfig {
  /**
   * How far back a repository's *automatic* backfill reaches when it enters scope. A starting
   * point, not a ceiling: a member-requested history sync extends coverage earlier than this, and
   * changing it does not retroactively change what has already been ingested — coverage depth is
   * recorded per repository (design.md D3).
   */
  backfillWindowDays: number;
  /** Incremental sync cadence in minutes (design.md D3). */
  syncIntervalMinutes: number;
  /** Overlap added to each incremental window so nothing falls between two syncs. */
  syncOverlapMinutes: number;
  /** Pause non-urgent sync work below this many remaining API points. */
  rateLimitSafetyThreshold: number;
  /** Minimum gap between accepted on-demand sync requests for a workspace. */
  onDemandSyncDebounceSeconds: number;
  /**
   * Pages one history sync job walks before re-enqueueing itself, so a repository with years of
   * pull requests cannot monopolise a worker (design.md D1).
   */
  historyPagesPerRun: number;
}

export interface AuthConfig {
  sessionSecret: string;
  sessionInactivityMinutes: number;
  permissionCacheSeconds: number;
  baseUrl: string;
}

export interface JobsConfig {
  /**
   * Shared secret authenticating the drain endpoint. Unset means the endpoint refuses every
   * request, so a deployment that does not use it is inert rather than open (design D6).
   *
   * Read from `JOBS_DRAIN_SECRET`, falling back to `CRON_SECRET`, which is the header Vercel's
   * scheduler already sends.
   */
  drainSecret: string | undefined;
  /** Wall-clock budget for one drain pass. */
  drainBudgetMs: number;
  /** Held back from the budget so a pass never starts a job it cannot finish (design D3). */
  drainReserveMs: number;
}

/**
 * The model provider every AI feature runs through (design D4).
 *
 * `provider` unset is the *unconfigured* state, not an error: AI features report themselves as
 * unconfigured and every deterministic surface is untouched. Configuration that is set but
 * incoherent is a named failure — see `resolveProvider` in `src/ai/resolve.ts`.
 *
 * No variable here is prefixed `NEXT_PUBLIC_`, so none can be inlined into client JavaScript
 * (design D10).
 */
export interface AiConfig {
  provider: string | undefined;
  baseUrl: string | undefined;
  apiKey: string | undefined;
  model: string | undefined;
  /** Per-feature overrides; fall back to `model`. */
  classificationModel: string | undefined;
  insightsModel: string | undefined;
  /** Bounds on the synchronous path. The batch path is bounded by the provider itself. */
  requestTimeoutMs: number;
  maxConcurrency: number;
  maxRetries: number;
  /**
   * The insight spend bound, in cents per period, for a workspace that has not set its own.
   *
   * Deliberately a deployment setting rather than a workspace one: it is the operator who knows
   * what the provider costs and what the budget is, and a number in a settings page is a decision
   * an owner has to guess at. It is bounded by default for the same reason insights are off by
   * default — the safe direction to be wrong in is spending too little (design R3).
   *
   * A workspace's own stored bound, if it has one, wins. To run effectively unbounded, set this
   * high rather than to zero: zero means no spend is permitted at all.
   */
  insightSpendBoundCents: number;
  /**
   * How long a spend period lasts. Without it the bound is a *lifetime* bound: a workspace that
   * reached it stayed paused forever, because `spend_period_start` was written and read but never
   * compared to now (design D11).
   */
  spendPeriodDays: number;
  /**
   * What the provider charges, in cents per million tokens. Zero — the default — means the price
   * is not known here, and recorded spend falls back to the per-item estimate. It is left unset
   * rather than guessed: a made-up price in the ledger is worse than an admitted estimate.
   */
  inputCentsPerMillionTokens: number;
  outputCentsPerMillionTokens: number;
  /**
   * How many insight requests one member may make per hour. Insight generation is triggered by a
   * person now (design D12), so this is what stops one member looping the control to drain the
   * workspace's period bound.
   */
  insightRequestsPerMemberPerHour: number;
}

export interface AppConfig {
  databaseUrl: string;
  /** Optional direct (unpooled) connection used by job execution only (design D5). */
  databaseUrlDirect: string | undefined;
  github: GitHubAppConfig;
  sync: SyncConfig;
  auth: AuthConfig;
  jobs: JobsConfig;
  ai: AiConfig;
}

let cached: AppConfig | undefined;

export function loadConfig(): AppConfig {
  if (cached) return cached;
  cached = {
    databaseUrl: required('DATABASE_URL'),
    // `DATABASE_URL_UNPOOLED` is what Vercel's Neon integration provisions and keeps in sync.
    databaseUrlDirect: optional('DATABASE_URL_DIRECT') ?? optional('DATABASE_URL_UNPOOLED'),
    github: {
      appId: required('GITHUB_APP_ID'),
      privateKey: normalizePrivateKey(required('GITHUB_APP_PRIVATE_KEY')),
      clientId: required('GITHUB_OAUTH_CLIENT_ID'),
      clientSecret: required('GITHUB_OAUTH_CLIENT_SECRET'),
      webhookSecret: optional('GITHUB_WEBHOOK_SECRET'),
      apiBaseUrl: optional('GITHUB_API_BASE_URL') ?? 'https://api.github.com',
      graphqlUrl: optional('GITHUB_GRAPHQL_URL') ?? 'https://api.github.com/graphql',
      appSlug: optional('GITHUB_APP_SLUG'),
    },
    sync: {
      backfillWindowDays: integer('BACKFILL_WINDOW_DAYS', 90),
      syncIntervalMinutes: integer('SYNC_INTERVAL_MINUTES', 15),
      syncOverlapMinutes: integer('SYNC_OVERLAP_MINUTES', 30),
      rateLimitSafetyThreshold: integer('RATE_LIMIT_SAFETY_THRESHOLD', 200),
      onDemandSyncDebounceSeconds: integer('ON_DEMAND_SYNC_DEBOUNCE_SECONDS', 120),
      historyPagesPerRun: integer('HISTORY_PAGES_PER_RUN', 5),
    },
    auth: {
      sessionSecret: required('SESSION_SECRET'),
      sessionInactivityMinutes: integer('SESSION_INACTIVITY_MINUTES', 60 * 24 * 7),
      permissionCacheSeconds: integer('PERMISSION_CACHE_SECONDS', 300),
      baseUrl: optional('APP_BASE_URL') ?? 'http://localhost:3000',
    },
    jobs: jobDefaults(),
    ai: aiDefaults(),
  };
  return cached;
}

/** Job execution settings without requiring GitHub secrets — used by the drain endpoint. */
export function jobDefaults(): JobsConfig {
  return {
    drainSecret: optional('JOBS_DRAIN_SECRET') ?? optional('CRON_SECRET'),
    drainBudgetMs: integer('JOBS_DRAIN_BUDGET_MS', 60_000),
    drainReserveMs: integer('JOBS_DRAIN_RESERVE_MS', 30_000),
  };
}

/**
 * AI settings without requiring GitHub secrets — used by provider resolution and tests.
 *
 * Nothing is `required()`: an absent provider is a state of the product, so reading this on a
 * deployment with no AI configuration must not throw (design D4).
 */
export function aiDefaults(): AiConfig {
  return {
    provider: optional('AI_PROVIDER'),
    baseUrl: optional('AI_BASE_URL'),
    apiKey: optional('AI_API_KEY'),
    model: optional('AI_MODEL'),
    classificationModel: optional('AI_CLASSIFICATION_MODEL'),
    insightsModel: optional('AI_INSIGHTS_MODEL'),
    requestTimeoutMs: integer('AI_REQUEST_TIMEOUT_MS', 60_000),
    maxConcurrency: integer('AI_MAX_CONCURRENCY', 4),
    maxRetries: integer('AI_MAX_RETRIES', 3),
    insightSpendBoundCents: integer('AI_INSIGHT_SPEND_BOUND_CENTS', 500),
    spendPeriodDays: integer('AI_SPEND_PERIOD_DAYS', 30),
    inputCentsPerMillionTokens: decimal('AI_INPUT_CENTS_PER_MTOK', 0),
    outputCentsPerMillionTokens: decimal('AI_OUTPUT_CENTS_PER_MTOK', 0),
    insightRequestsPerMemberPerHour: integer('AI_INSIGHT_REQUESTS_PER_MEMBER_PER_HOUR', 20),
  };
}

/** Test seam: forget the memoized configuration. */
export function resetConfigCache(): void {
  cached = undefined;
}

/** Sync settings without requiring GitHub secrets — used by pure computation paths and tests. */
export function syncDefaults(): SyncConfig {
  return {
    backfillWindowDays: integer('BACKFILL_WINDOW_DAYS', 90),
    syncIntervalMinutes: integer('SYNC_INTERVAL_MINUTES', 15),
    syncOverlapMinutes: integer('SYNC_OVERLAP_MINUTES', 30),
    rateLimitSafetyThreshold: integer('RATE_LIMIT_SAFETY_THRESHOLD', 200),
    onDemandSyncDebounceSeconds: integer('ON_DEMAND_SYNC_DEBOUNCE_SECONDS', 120),
    historyPagesPerRun: integer('HISTORY_PAGES_PER_RUN', 5),
  };
}
