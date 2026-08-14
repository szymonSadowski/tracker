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
import { toggleClassificationAction, toggleInsightsAction } from './actions';
/**
 * One description per state, shared with the pull request list and the complexity chart (design
 * D13). This page used to word the union itself, and said *"Configured and on, but the provider is
 * not responding"* — a provider fault nothing anywhere establishes, contradicting the list on the
 * same screen.
 */
import { availabilityDescription } from '@/surfaces/ai-availability';

/**
 * An on/off control for one AI feature.
 *
 * The switch *is* the submit button, so there is nothing to save and no state to reconcile — one
 * click, one server action, one re-render. That also keeps the page a server component: no client
 * JavaScript, and the animation is a CSS transition on the rendered state (design D10).
 */
function FeatureToggle({
  action,
  enabled,
  label,
}: {
  action: () => Promise<void>;
  enabled: boolean;
  label: string;
}) {
  return (
    <form action={action}>
      <button type="submit" role="switch" aria-checked={enabled} className="switch-row">
        <span className={enabled ? 'switch switch-on' : 'switch'} aria-hidden="true">
          <span className="switch-knob" />
        </span>
        <span>{label}</span>
      </button>
    </form>
  );
}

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
  // An organization's installation is not reachable under /settings/installations — that path
  // covers only the viewer's own account, and answers 404 for anything else.
  const configureUrl = installation
    ? installation.accountType === 'Organization'
      ? `https://github.com/organizations/${installation.accountLogin}/settings/installations/${installation.githubInstallationId}`
      : `https://github.com/settings/installations/${installation.githubInstallationId}`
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
          {availabilityDescription(classification.availability, 'classification')} · revision{' '}
          {classification.version} · {classification.classified} classified,{' '}
          {classification.pending} pending, {classification.failed} failed,{' '}
          {classification.corrected} corrected by hand
          {classification.pausedReason ? ` · ${classification.pausedReason}` : ''}
        </p>
        <p className="muted">
          Classification sends titles, descriptions, commit messages, changed paths, and line
          counts. It sends no file contents.
        </p>

        <FeatureToggle
          action={toggleClassificationAction.bind(
            null,
            workspaceId,
            !classificationSettings.enabled,
          )}
          enabled={classificationSettings.enabled}
          label="Classification"
        />

        <h3>Insights</h3>
        <p className="muted">
          {availabilityDescription(insights.availability, 'insights')} · revision {insights.version}{' '}
          · {insights.insighted} with an insight, {insights.pending} in flight, {insights.failed}{' '}
          failed, {insights.corrected} corrected by hand, {insights.truncated} formed from a partial
          view
          {insights.pausedReason ? ` · ${insights.pausedReason}` : ''}
        </p>
        <p className="muted">
          Spend so far this period: {insights.enabled ? insightSettings.spendConsumedCents : 0}c of
          a {insightSettings.effectiveSpendBoundCents}c bound, set for this deployment. Spend is
          counted when a result arrives, at what the provider reports where it reports it, so work
          dispatched and never delivered costs nothing.
        </p>
        {/*
          Turning insights on permits generation; it does not start it (design D12). Saying so here
          is what stops an owner reading a flat consumption figure as a broken feature.
        */}
        <p className="muted">
          Turning insights on permits analysis in this workspace — it does not start any. Nothing is
          generated until a member uses the <strong>AI Analyze</strong> control on a pull request in
          the list, so spend follows attention rather than backlog size.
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
          . Diffs are bounded — excluded paths are omitted, and there are per-file and
          per-pull-request size limits — and are never stored by this application. Classification is
          unaffected and continues to send no file contents.
        </p>

        <FeatureToggle
          action={toggleInsightsAction.bind(null, workspaceId, !insightSettings.enabled)}
          enabled={insightSettings.enabled}
          label="AI Insights"
        />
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
