import { loadConfig } from '@/config/env';
import { db } from '@/db/client';
import { loadWorkspacePage } from '@/ui/page-access';
import { installationForWorkspace } from '@/installations/service';
import { listRepositories, syncStatus } from '@/repositories/store';
import { listMembers } from '@/workspaces/store';
import { CoverageState, DataCompleteness, Section } from '@/ui/components';
import { formatDate, relativeTime } from '@/ui/format';
import { classificationState, loadClassificationSettings } from '@/classification/store';
import { insightState, loadInsightSettings } from '@/insights/store';
import { HistorySyncControl } from './history-sync';
import { SyncNowButton } from './sync-now';
import { saveClassificationSettingsAction, saveInsightSettingsAction } from './actions';

/**
 * Why an AI feature is producing nothing. Four different causes, three of which an owner can act
 * on, kept apart rather than collapsed into "unavailable" (spec: work-classification MODIFIED).
 */
const AVAILABILITY_COPY: Record<string, string> = {
  off: 'Turned off for this workspace',
  unconfigured: 'No model provider is configured for this deployment',
  misconfigured: 'The model provider is configured incorrectly',
  unavailable: 'Configured and on, but the provider is not responding',
  running: 'Running',
};

/** Installation settings: repository scope, connection health, and sync state. Owner only. */
export default async function SettingsPage({
  params,
}: {
  params: Promise<{ workspaceId: string }>;
}) {
  const { workspaceId } = await params;
  await loadWorkspacePage(workspaceId, { requireOwner: true });

  const [
    installation,
    repositories,
    status,
    members,
    classification,
    insights,
    insightSettings,
    classificationSettings,
  ] = await Promise.all([
      installationForWorkspace(db(), workspaceId),
      listRepositories(db(), workspaceId),
      syncStatus(db(), workspaceId),
      listMembers(db(), workspaceId),
      classificationState(db(), workspaceId),
      insightState(db(), workspaceId),
      loadInsightSettings(db(), workspaceId),
      loadClassificationSettings(db(), workspaceId),
    ]);
  const config = loadConfig();
  // Named so an owner knows where diffs would go. Never a credential — only the endpoint, and only
  // to an owner on a server-rendered page (design D10).
  const providerEndpoint = config.ai.baseUrl ?? 'the provider’s own endpoint';
  const slug = config.github.appSlug;
  const configureUrl = installation
    ? `https://github.com/settings/installations/${installation.githubInstallationId}`
    : slug
      ? `https://github.com/apps/${slug}/installations/new`
      : undefined;
  // Kept separate from configureUrl: adding an account is a different action from managing this
  // one, and the two must not collapse into a single link when no installation exists (D2).
  const installElsewhereUrl = slug
    ? `https://github.com/apps/${slug}/installations/new`
    : undefined;

  return (
    <main>
      <h1>Settings</h1>

      <Section title="GitHub App installation">
        {installation ? (
          <>
            <p className="muted">
              Installed on {installation.accountLogin} · status: {installation.status}
              {installation.statusReason ? ` (${installation.statusReason})` : ''} · repository
              selection: {installation.repositorySelection}
            </p>
            {installation.status === 'needs_attention' ? (
              <p className="notice notice-warn">
                GitHub rejected this installation&rsquo;s credentials, so syncing is paused.
                Reconnect it on GitHub to resume.
              </p>
            ) : null}
            {configureUrl ? (
              <a className="button" href={configureUrl} target="_blank" rel="noreferrer">
                Manage repositories on GitHub
              </a>
            ) : null}
          </>
        ) : (
          <p className="muted">No installation is connected to this workspace.</p>
        )}

        <h3 style={{ marginTop: '1.5rem' }}>Another GitHub account</h3>
        <p className="muted">
          An installation covers one GitHub account. Installing on another account — an
          organization, say — creates a separate workspace for it; it does not add that
          account&rsquo;s repositories to this one.
        </p>
        <p className="muted">
          An organization is absent from GitHub&rsquo;s list of install targets when the App is
          installable on a single account only, or when you are not an owner of that organization —
          in which case the organization&rsquo;s approval flow applies.
        </p>
        {installElsewhereUrl ? (
          <a
            className="button button-secondary"
            href={installElsewhereUrl}
            target="_blank"
            rel="noreferrer"
          >
            Install on another GitHub account
          </a>
        ) : (
          <p className="muted">
            No GitHub App slug is configured here, so an additional installation must be started
            from the App&rsquo;s own page on GitHub.
          </p>
        )}
      </Section>

      <Section title="Sync">
        <p className="muted">
          Both requests fetch pull requests; they differ in the direction they move along the
          timeline. One brings the workspace up to date with what has changed since the last sync;
          the other extends coverage backwards into history the workspace does not hold yet.
        </p>
        <SyncNowButton workspaceId={workspaceId} />
        <HistorySyncControl workspaceId={workspaceId} />
      </Section>

      <Section title="Repositories">
        <DataCompleteness {...status} isOwner />
        <table>
          <thead>
            <tr>
              <th>Repository</th>
              <th>In scope</th>
              <th>Backfill</th>
              <th>Data from</th>
              <th>Last successful sync</th>
              <th>Last error</th>
            </tr>
          </thead>
          <tbody>
            {repositories.map((repository) => (
              <tr key={repository.id}>
                <td>{repository.fullName}</td>
                <td>{repository.inScope ? 'yes' : 'no — data retained'}</td>
                <td>{repository.backfillState}</td>
                <td>
                  <CoverageState
                    coverage={{
                      coveredFrom: repository.historyCoveredFrom,
                      historyComplete: repository.historyComplete,
                      historyState: repository.historyState,
                      historyError: repository.historyError,
                    }}
                  />
                </td>
                <td className="numeric">
                  {repository.lastSuccessAt ? formatDate(repository.lastSuccessAt) : 'never'}
                  {repository.lastSuccessAt ? (
                    <span className="muted"> ({relativeTime(repository.lastSuccessAt)})</span>
                  ) : null}
                </td>
                <td className={repository.lastError ? '' : 'absent'}>
                  {repository.lastError ?? '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>

      <Section title="AI features">
        <p className="muted">
          Both features are optional and neither can move a deterministic number. With no provider
          configured, or with a feature turned off, every latency, throughput, churn, and size
          metric is computed and displayed exactly as it is now.
        </p>

        <h3>Model provider</h3>
        <p className="muted">
          {insights.provider.state === 'unconfigured'
            ? 'Not configured. This deployment names no model provider, so no AI request is made and no AI job fails on that account.'
            : insights.provider.state === 'misconfigured'
              ? `Configured incorrectly: ${insights.provider.reason}`
              : `${insights.provider.provider} · model ${insights.provider.model}`}
        </p>

        <h3>Classification</h3>
        <p className="muted">
          {AVAILABILITY_COPY[classification.availability]} · revision {classification.version} ·{' '}
          {classification.classified} classified, {classification.pending} pending,{' '}
          {classification.failed} failed, {classification.corrected} corrected by hand
          {classification.pausedReason ? ` · ${classification.pausedReason}` : ''}
        </p>
        <p className="muted">
          Classification sends titles, descriptions, commit messages, changed paths, and line
          counts. It sends no file contents.
        </p>

        <form action={saveClassificationSettingsAction.bind(null, workspaceId)}>
          <label>
            <input
              type="checkbox"
              name="enabled"
              defaultChecked={classificationSettings.enabled}
            />{' '}
            Enable classification for this workspace
          </label>
          <label>
            Spend bound per period, in cents (blank for unbounded)
            <input
              type="number"
              name="spendBoundCents"
              min={0}
              defaultValue={classificationSettings.spendBoundCents ?? ''}
            />
          </label>
          <label>
            Confidence threshold (0–1). Below it a work type is stored and shown on the pull
            request, but counts as unclassified for the ratios.
            <input
              type="number"
              name="confidenceThreshold"
              min={0}
              max={1}
              step={0.05}
              defaultValue={classificationSettings.confidenceThreshold}
            />
          </label>
          <button type="submit">Save</button>
        </form>

        <h3>Insights</h3>
        <p className="muted">
          {AVAILABILITY_COPY[insights.availability]} · revision {insights.version} ·{' '}
          {insights.insighted} with an insight, {insights.pending} pending, {insights.failed}{' '}
          failed, {insights.corrected} corrected by hand, {insights.truncated} formed from a partial
          view
          {insights.pausedReason ? ` · ${insights.pausedReason}` : ''}
        </p>
        <p className="muted">
          Spend so far this period: {insights.enabled ? insightSettings.spendConsumedCents : 0}c
          {insightSettings.spendBoundCents === null
            ? ' of an unbounded budget'
            : ` of a ${insightSettings.spendBoundCents}c bound`}
          .
        </p>

        {/*
          The disclosure sits at the control that causes it, not in a document somewhere (design
          R8, spec: "Enabling insights discloses that diffs are sent to the provider").
        */}
        <p className="notice notice-warn">
          Turning insights on sends the content of this workspace&rsquo;s pull request diffs to{' '}
          {insights.provider.state === 'configured'
            ? `the configured provider (${insights.provider.provider}${
                insights.provider.state === 'configured' ? ` at ${providerEndpoint}` : ''
              })`
            : 'the configured model provider'}
          . Diffs are bounded — excluded paths are omitted, and there are per-file and per-pull-request
          size limits — and are never stored by this application. Classification is unaffected and
          continues to send no file contents.
        </p>

        <form action={saveInsightSettingsAction.bind(null, workspaceId)}>
          <label>
            <input type="checkbox" name="enabled" defaultChecked={insightSettings.enabled} /> Enable
            insights for this workspace
          </label>
          <label>
            Spend bound per period, in cents (blank for unbounded)
            <input
              type="number"
              name="spendBoundCents"
              min={0}
              defaultValue={insightSettings.spendBoundCents ?? ''}
            />
          </label>
          <button type="submit">Save</button>
        </form>
      </Section>

      <Section title="Members">
        <table>
          <thead>
            <tr>
              <th>Member</th>
              <th>Rights</th>
            </tr>
          </thead>
          <tbody>
            {members.map((member) => (
              <tr key={member.userId}>
                <td>{member.login}</td>
                <td>{member.role}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="muted" style={{ marginTop: '0.5rem' }}>
          Members see only the repositories they can read on GitHub; there is no second permission
          model here.
        </p>
      </Section>
    </main>
  );
}
