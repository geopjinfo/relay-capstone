import { FeatureOff } from '../components/feature-off.js';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type JSX } from 'react';
import type { FlagName, FlagsResponse } from '@relay/contract';
import { ApiError } from '../api/api-fetch.js';
import { SETTINGS_PAGES, type AdminSectionId } from '../app/settings.js';
import { Button } from '../components/button.js';
import { ErrorBanner, needsAccountTotp } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { useAdminFeaturesAccess, useAdminSettings } from '../hooks/use-admin-settings.js';
import { aiGatewayEnabled, multiTenancyEnabled, orgSsoEnabled } from '../hooks/use-profile.js';
import { currentSpace, useActiveWorkspace, useMyOrgs } from '../hooks/use-org-settings.js';
import { PageHeader } from '../components/page-header.js';
import { Panel } from '../components/panel.js';
import { AiSettingsPage } from './ai-settings-page.js';
import { ApiKeysPage } from './api-keys-page.js';
import { DataRetentionPage } from './data-retention-page.js';
import { FeaturesPage } from './features-page.js';
import { InboundWebhooksPage } from './inbound-webhooks-page.js';
import { OutboundWebhooksPage } from './outbound-webhooks-page.js';
import { RuntimeSettingsPage } from './runtime-settings-page.js';
import { SchedulesPage } from './schedules-page.js';
import { SecretsPage } from './secrets-page.js';
import { WorkspaceSetupLink } from './setup-context.js';
import { MembersPage } from './members-page.js';
import { AccessPolicyPage } from './org/access-policy-page.js';
import { OrgSsoPage } from './org/org-sso-page.js';
import { OrgAuditPage, ORG_AUDIT_UNAVAILABLE } from './org/org-audit-page.js';
import { OrgMembersPage } from './org/org-members-page.js';
import { WorkspacesPage } from './org/workspaces-page.js';
import { UsagePage } from './org/usage-page.js';
import { BillingPage } from './org/billing-page.js';
import { SUPPORT_ACCESS_SINGLE, SupportAccessPage } from './org/support-access-page.js';
import { OrganizationPage } from './organization-page.js';
import { ProjectsPage } from './projects-page.js';
import { SystemHealthPanel } from './system-health.js';
import { MemberRoleGuidance } from './settings-page.js';

type AdminPageId = 'admin' | AdminSectionId;

const GROUPS: ReadonlyArray<{ label: string; pages: readonly AdminPageId[] }> = [
  { label: 'Workspace', pages: ['admin', 'organization', 'workspaces', 'projects'] },
  {
    label: 'Access',
    pages: [
      'members',
      'org-members',
      'api-keys',
      'security',
      'access',
      'sso',
      'support-access',
      'org-audit',
    ],
  },
  { label: 'Automation', pages: ['secrets', 'inbound-webhooks', 'outbound-webhooks', 'schedules'] },
  { label: 'Data', pages: ['data'] },
  { label: 'Limits', pages: ['limits', 'usage', 'billing'] },
  { label: 'System', pages: ['system', 'features'] },
  { label: 'AI', pages: ['ai'] },
];

const MANAGEMENT_PAGES = {
  'api-keys': 'API keys',
  secrets: 'secrets',
  'outbound-webhooks': 'outbound webhooks',
} as const;

const INTEGRATION_FLAGS = {
  'api-keys': 'RELAY_API_KEYS',
  secrets: 'RELAY_SECRETS',
  'outbound-webhooks': 'RELAY_WEBHOOKS',
  schedules: 'RELAY_SCHEDULES',
} as const satisfies Record<keyof typeof MANAGEMENT_PAGES | 'schedules', FlagName>;

function isManagementPage(page: AdminPageId): page is keyof typeof MANAGEMENT_PAGES {
  return Object.hasOwn(MANAGEMENT_PAGES, page);
}

function disabledIntegration(boot: FlagsResponse, page: AdminPageId): FlagName | undefined {
  if (page !== 'schedules' && !isManagementPage(page)) return undefined;
  if (boot.profile !== 'production' || !bootFlagEnabled(boot, 'RELAY_ADMIN_INTEGRATIONS'))
    return undefined;
  const flag = INTEGRATION_FLAGS[page];
  return bootFlagEnabled(boot, flag) ? undefined : flag;
}

function bootFlagEnabled(boot: FlagsResponse, flag: FlagName): boolean {
  return boot.flags.some(({ name, value }) => name === flag && value);
}

// RELAY_BILLING joins the flag registry with the billing api (REQ-771), so it is read by name.
function billingEnabled(boot: FlagsResponse): boolean {
  const flag: string = 'RELAY_BILLING';
  return boot.flags.some(({ name, value }) => name === flag && value);
}

// The preview's settings nav (D-2480): quiet muted links, the current one on a subtle fill with
// an accent edge drawn by a border, since inset shadows are reserved for focus (REQ-303).
const NAV_LINK =
  'flex min-h-8 items-center rounded-control border-l-2 border-transparent px-2 py-1 text-sm text-fg-muted no-underline hover:bg-subtle hover:text-fg aria-[current=page]:border-accent aria-[current=page]:bg-subtle aria-[current=page]:font-medium aria-[current=page]:text-fg';

type AdminNavItem = { page: AdminPageId; label: string };
type AdminNavGroup = { label: string; items: readonly AdminNavItem[] };

function adminPageLabel(page: AdminPageId): string {
  return page === 'admin' ? 'Workspace overview' : SETTINGS_PAGES[page];
}

function highlightLabel(label: string, query: string): JSX.Element | string {
  if (query === '') return label;
  const index = label.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
  if (index < 0) return label;
  const end = index + query.length;
  return (
    <>
      {label.slice(0, index)}
      <mark className="rounded-control bg-warning-subtle text-fg">{label.slice(index, end)}</mark>
      {label.slice(end)}
    </>
  );
}

// Projects show only where the api serves them, so other deployments keep their links as they were.
function AdminNav({
  writable,
  production,
  projects,
  ai,
  billing,
  multi,
  orgSso,
}: {
  writable: boolean;
  production: boolean;
  projects: boolean;
  ai: boolean;
  billing: boolean;
  multi: boolean;
  orgSso: boolean;
}): JSX.Element {
  const searchId = useId();
  const [filter, setFilter] = useState('');
  // The count's live region mounts on first focus, so only people who search get one and the
  // page's own announcements keep the first polite region.
  const [searching, setSearching] = useState(false);
  const query = filter.trim();
  const foldedQuery = query.toLocaleLowerCase();
  const groups = GROUPS.filter(({ pages }) => ai || !pages.includes('ai'))
    .map<AdminNavGroup>(({ label, pages }) => ({
      label,
      items: pages
        .filter((page) =>
          page === 'security' ? production && writable : writable || !isManagementPage(page),
        )
        // The organization and its projects come with the same flag (REQ-448).
        .filter(
          (page) =>
            projects || (page !== 'projects' && page !== 'organization' && page !== 'workspaces'),
        )
        .filter((page) => billing || page !== 'billing')
        // Per-org SSO is served only when its multi-mode flag is on (REQ-736).
        .filter((page) => orgSso || page !== 'sso')
        // Support access is between an org and the install's operator: multi mode only (REQ-781).
        .filter((page) => multi || page !== 'support-access')
        // The org audit needs audit:read, as the workspace audit does, and many orgs (REQ-735).
        .filter((page) => (multi && writable) || page !== 'org-audit')
        .map((page) => ({ page, label: adminPageLabel(page) })),
    }))
    .filter(({ items }) => items.length > 0);
  const filteredGroups = groups
    .map<AdminNavGroup>(({ label, items }) => {
      const groupMatches = foldedQuery !== '' && label.toLocaleLowerCase().includes(foldedQuery);
      return {
        label,
        items:
          foldedQuery === '' || groupMatches
            ? items
            : items.filter((item) => item.label.toLocaleLowerCase().includes(foldedQuery)),
      };
    })
    .filter(({ items }) => items.length > 0);
  const matchCount = filteredGroups.reduce((total, group) => total + group.items.length, 0);
  const countLabel = `${String(matchCount)} ${matchCount === 1 ? 'setting' : 'settings'}`;

  return (
    <nav
      aria-label="Admin"
      className="grid content-start grid-cols-[repeat(auto-fit,minmax(8rem,1fr))] gap-x-3 gap-y-4 lg:sticky lg:top-0 lg:grid-cols-1 lg:gap-y-3"
    >
      <div className="col-span-full grid gap-1">
        <label htmlFor={searchId} className="sr-only">
          Find a setting
        </label>
        <input
          id={searchId}
          type="search"
          placeholder="Find a setting"
          className="min-h-8 min-w-0 rounded-control border border-border-strong bg-surface px-2 text-sm"
          value={filter}
          onFocus={() => {
            setSearching(true);
          }}
          onChange={(event) => {
            setFilter(event.currentTarget.value);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') setFilter('');
          }}
        />
        {/* aria-live, not role=status: pages under this nav own the one status line. */}
        {searching && (
          <span aria-live="polite" className="sr-only">
            {query === '' ? '' : countLabel}
          </span>
        )}
      </div>
      {filteredGroups.length === 0 ? (
        <p className="col-span-full m-0 px-2 text-sm text-fg-muted">
          No settings match “{filter}”.
        </p>
      ) : (
        filteredGroups.map(({ label, items }) => (
          <div key={label} className="min-w-0">
            <h2 className="m-0 px-2 pb-1 label-caps text-fg-subtle">{label}</h2>
            <ul className="m-0 grid list-none gap-px p-0" role="list">
              {items.map(({ page, label: itemLabel }) => (
                <li key={page}>
                  {page === 'admin' ? (
                    <Link
                      to="/settings/admin"
                      activeOptions={{ exact: true, includeSearch: false }}
                      className={NAV_LINK}
                    >
                      {highlightLabel(itemLabel, query)}
                    </Link>
                  ) : (
                    <Link
                      to="/settings/admin/$page"
                      params={{ page }}
                      activeOptions={{ exact: true, includeSearch: false }}
                      className={NAV_LINK}
                    >
                      {highlightLabel(itemLabel, query)}
                    </Link>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ))
      )}
    </nav>
  );
}

const ORG_PAGES: ReadonlySet<AdminPageId> = new Set([
  'org-members',
  'workspaces',
  'usage',
  'billing',
  'access',
  'sso',
  'support-access',
  'org-audit',
]);

function groupOf(page: AdminPageId): string {
  return GROUPS.find(({ pages }) => pages.includes(page))?.label ?? 'Workspace';
}

// The eyebrow says where a setting applies (D-2480): the org and workspace when there are many,
// the nav group otherwise. Org-wide pages name only the org, since no workspace scopes them.
function SettingsEyebrow({ page, multi }: { page: AdminPageId; multi: boolean }): JSX.Element {
  if (!multi) return <>Settings · {groupOf(page)}</>;
  return <SpaceEyebrow page={page} />;
}

function SpaceEyebrow({ page }: { page: AdminPageId }): JSX.Element {
  // The shell's switcher already reads this, so it comes from the cache, not a new call.
  const orgs = useMyOrgs();
  const active = useActiveWorkspace();
  const here = orgs.data ? currentSpace(orgs.data, active) : null;
  if (here === null) return <>Settings · {groupOf(page)}</>;
  if (ORG_PAGES.has(page)) return <>Organization · {here.org.name}</>;
  return (
    <>
      Settings · {here.org.name}
      {here.workspace === null ? '' : ` / ${here.workspace.name}`}
    </>
  );
}

function SystemSettings({ boot }: { boot: FlagsResponse }): JSX.Element {
  return (
    <dl className="m-0 grid gap-2">
      <div className="rounded-control border border-border bg-surface p-3">
        <dt className="font-mono">RELAY_PROFILE</dt>
        <dd className="m-0">{boot.profile}</dd>
        <dd className="m-0 text-fg-muted">
          Deployment environment (defaults to graded outside production builds)
        </dd>
      </div>
      {boot.flags.map(({ name, value, source, description }) => (
        <div key={name} className="rounded-control border border-border bg-surface p-3">
          <dt className="font-mono wrap-anywhere">{name}</dt>
          <dd className="m-0">{value ? 'On' : 'Off'}</dd>
          <dd className="m-0 text-fg-muted">
            {source === 'env' ? 'Environment variable' : 'Profile default'}
          </dd>
          <dd className="m-0">{description}</dd>
        </div>
      ))}
    </dl>
  );
}

export function AdminPage({ page }: { page: AdminPageId }): JSX.Element {
  // Switching queries must run the access check again, even when the data is cached.
  return <AdminSettingsPage key={page === 'features' ? 'features' : 'settings'} page={page} />;
}

function AdminSettingsPage({ page }: { page: AdminPageId }): JSX.Element {
  const features = page === 'features';
  const settings = useAdminSettings(features);
  const verified = settings.isSuccess && settings.isFetchedAfterMount ? settings.data : undefined;
  const featuresWritable = useAdminFeaturesAccess(
    features && verified?.boot.profile === 'production',
  );
  const writable = features ? featuresWritable : verified?.writable === true;
  // A failed re-check before a schedule change keeps the page read-only instead of unmounting it.
  const [checkedOnce, setCheckedOnce] = useState(false);
  if (verified !== undefined && !checkedOnce) setCheckedOnce(true);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    // Let the router restore the scroll position before focus can scroll a stacked page.
    const previousFocus = document.activeElement;
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === previousFocus) heading.current?.focus();
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [page]);

  const graded = verified?.boot.profile === 'graded';

  async function verifyWriteAccess(): Promise<boolean> {
    const result = await settings.refetch({ throwOnError: true });
    const access = result.data;
    return (
      access?.writable === true &&
      disabledIntegration(access.boot, page) === undefined &&
      (page !== 'data' || bootFlagEnabled(access.boot, 'RELAY_RETENTION'))
    );
  }

  function content(): JSX.Element | null {
    if (
      page === 'admin' ||
      page === 'projects' ||
      page === 'organization' ||
      page === 'system' ||
      page === 'features' ||
      page === 'data' ||
      page === 'limits' ||
      page === 'security' ||
      page === 'members' ||
      page === 'ai' ||
      page === 'usage' ||
      page === 'billing' ||
      page === 'access' ||
      page === 'sso' ||
      page === 'support-access' ||
      page === 'org-audit' ||
      page === 'org-members' ||
      page === 'workspaces' ||
      isManagementPage(page)
    ) {
      if (settings.isError) return null;
      if (verified === undefined) return <Loading />;
    }
    if (page === 'schedules' && verified === undefined && !checkedOnce) {
      // Schedule data waits for the first access and flag check, so a failed one loads nothing.
      return settings.isError ? null : <Loading />;
    }
    if (isManagementPage(page) && !writable) {
      return graded ? null : <p>Only admins and owners can manage {MANAGEMENT_PAGES[page]}.</p>;
    }
    const disabled = verified === undefined ? undefined : disabledIntegration(verified.boot, page);
    if (disabled !== undefined)
      return (
        <p>
          This section is disabled for this deployment. Enable <code>{disabled}</code> and the
          settings it needs, then restart the affected processes.
        </p>
      );
    switch (page) {
      case 'admin':
        return (
          <Panel
            titleId="admin-workspace"
            title="This workspace"
            actions={
              <span className="text-sm text-fg-muted">
                {writable
                  ? 'You can manage this workspace.'
                  : 'Your workspace access is read-only here.'}
              </span>
            }
          >
            {/* The API serves DEFAULT_SCOPE, seeded by migration 0003. */}
            <dl className="m-0 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
              <dt className="text-fg-subtle">Workspace name</dt>
              <dd className="m-0">
                <WorkspaceSetupLink />
              </dd>
              <dt className="text-fg-subtle">Workspace ID</dt>
              <dd className="m-0 font-mono">ws_default</dd>
            </dl>
          </Panel>
        );
      case 'projects':
        if (graded) return <p>Projects are available in production.</p>;
        if (verified === undefined || !bootFlagEnabled(verified.boot, 'RELAY_WORKSPACE_PROJECTS'))
          return (
            <p>
              Projects are disabled for this deployment. Enable{' '}
              <code>RELAY_WORKSPACE_PROJECTS</code> on the api, then restart it.
            </p>
          );
        return <ProjectsPage writable={writable} />;
      case 'organization':
        if (graded)
          return (
            <FeatureOff
              name="Organization"
              what="The organization above your workspaces: its name, members, workspaces and projects."
            >
              Organization settings are available in production.
            </FeatureOff>
          );
        if (verified === undefined || !bootFlagEnabled(verified.boot, 'RELAY_WORKSPACE_PROJECTS'))
          return (
            <FeatureOff
              name="Organization"
              what="The organization above your workspaces: its name, members, workspaces and projects."
            >
              Organization settings are disabled for this deployment. Enable{' '}
              <code>RELAY_WORKSPACE_PROJECTS</code> on the api, then restart it.
            </FeatureOff>
          );
        return <OrganizationPage writable={writable} />;
      case 'workspaces':
        if (graded) return <p>Workspaces are available in production.</p>;
        return <WorkspacesPage />;
      case 'org-members':
        if (graded) return <p>Organization members are available in production.</p>;
        return <OrgMembersPage />;
      case 'usage':
        if (graded) return <p>Usage and limits are available in production.</p>;
        return <UsagePage />;
      case 'billing':
        if (graded) return <p>Plan and billing are available in production.</p>;
        return <BillingPage />;
      case 'access':
        if (graded) return <p>Sign-in and access settings are available in production.</p>;
        return <AccessPolicyPage writable={writable} multi={multiTenancyEnabled(verified?.boot)} />;
      case 'sso':
        if (graded) return <p>Single sign-on is available in production.</p>;
        if (!orgSsoEnabled(verified?.boot))
          return (
            <p>
              Single sign-on is off for this deployment. It needs multi-tenancy with{' '}
              <code>RELAY_ORG_SSO</code> on.
            </p>
          );
        return <OrgSsoPage />;
      case 'support-access':
        if (graded) return <p>Support access is available in production.</p>;
        // A single-org install has no support access routes, so it isn't asked (REQ-781).
        if (!multiTenancyEnabled(verified?.boot)) return <p>{SUPPORT_ACCESS_SINGLE}</p>;
        return <SupportAccessPage />;
      case 'org-audit':
        if (graded) return <p>The org audit is available in production.</p>;
        // A single-org install has no org audit route, so it isn't asked (REQ-735).
        if (!multiTenancyEnabled(verified?.boot)) return <p>{ORG_AUDIT_UNAVAILABLE}</p>;
        return <OrgAuditPage />;
      case 'members':
        if (graded) return <MemberRoleGuidance />;
        return writable ? <MembersPage /> : <p>Only admins and owners can manage members.</p>;
      case 'api-keys':
        return <ApiKeysPage />;
      case 'secrets':
        return <SecretsPage />;
      case 'inbound-webhooks':
        return <InboundWebhooksPage />;
      case 'outbound-webhooks':
        return <OutboundWebhooksPage />;
      case 'schedules':
        return (
          <>
            {verified?.boot.profile === 'production' && !writable && (
              <p role="status">Only admins and owners can change schedules.</p>
            )}
            <SchedulesPage writable={writable} verifyWriteAccess={verifyWriteAccess} />
          </>
        );
      case 'data':
        if (graded) return <p>The graded profile keeps finished runs indefinitely.</p>;
        if (verified?.writable !== true)
          return <p>Only admins and owners can view or manage run retention and erasure.</p>;
        if (!bootFlagEnabled(verified.boot, 'RELAY_RETENTION'))
          return <p>Run retention and erasure are disabled for this deployment.</p>;
        return <DataRetentionPage verifyWriteAccess={verifyWriteAccess} />;
      case 'limits':
        if (graded) return <p>Runtime settings are unavailable in this version.</p>;
        if (!writable) return <p>Only admins and owners can view runtime settings.</p>;
        return <RuntimeSettingsPage key="limits" section="limits" />;
      case 'security':
        if (graded) return <p>Security settings are unavailable in this version.</p>;
        if (!writable) return <p>Only admins and owners can view security settings.</p>;
        return <RuntimeSettingsPage key="security" section="security" />;
      case 'system':
        if (verified === undefined) return null;
        if (verified.boot.profile !== 'production') return <SystemSettings boot={verified.boot} />;
        // System health is an owner's or admin's (REQ-433): anyone else gets the flags alone.
        return (
          <>
            {writable ? (
              <SystemHealthPanel />
            ) : (
              <p className="m-0">Only admins and owners can see system health.</p>
            )}
            <h2 className="m-0">Profile and flags</h2>
            <SystemSettings boot={verified.boot} />
          </>
        );
      case 'ai':
        // The gateway's screens only where it runs (REQ-438): nothing under /ai/ is called here.
        if (verified === undefined || !aiGatewayEnabled(verified.boot))
          return (
            <p>
              AI providers and budgets are off for this deployment. They need the production profile
              with <code>RELAY_AI_GATEWAY</code> on.
            </p>
          );
        return <AiSettingsPage boot={verified.boot} writable={writable} />;
      case 'features':
        if (graded) return <p>Features are available in production.</p>;
        return verified?.registry === undefined ? null : (
          <FeaturesPage boot={verified.boot} registry={verified.registry} />
        );
    }
  }

  return (
    <div className="min-w-0">
      {/* The title fades with the section it names; the nav stays put. */}
      <div key={page} className="section-fade">
        <PageHeader
          titleId="admin-title"
          headingRef={heading}
          title={SETTINGS_PAGES[page]}
          eyebrow={<SettingsEyebrow page={page} multi={multiTenancyEnabled(verified?.boot)} />}
        />
      </div>
      <div className="grid min-w-0 gap-6 lg:grid-cols-[13.75rem_minmax(0,1fr)] lg:items-start lg:gap-7">
        <AdminNav
          writable={writable}
          production={verified?.boot.profile === 'production'}
          projects={
            verified !== undefined && bootFlagEnabled(verified.boot, 'RELAY_WORKSPACE_PROJECTS')
          }
          ai={verified !== undefined && aiGatewayEnabled(verified.boot)}
          billing={verified !== undefined && billingEnabled(verified.boot)}
          multi={multiTenancyEnabled(verified?.boot)}
          orgSso={orgSsoEnabled(verified?.boot)}
        />
        <section aria-labelledby="admin-title" className="min-w-0">
          <div key={page} className="section-fade grid gap-5">
            {graded && <p className="m-0">Admin is read-only in the graded profile.</p>}
            {settings.isError &&
              ((features || needsAccountTotp(settings.error)) &&
              settings.error instanceof ApiError ? (
                <ErrorBanner error={settings.error} onRetry={() => void settings.refetch()} />
              ) : (
                <div role="alert">
                  <p>
                    {settings.error instanceof ApiError
                      ? 'Could not verify Admin settings.'
                      : settings.error.message}
                  </p>
                  <Button
                    variant="secondary"
                    disabled={settings.isFetching}
                    onClick={() => void settings.refetch()}
                  >
                    Retry
                  </Button>
                </div>
              ))}
            {content()}
          </div>
        </section>
      </div>
    </div>
  );
}
