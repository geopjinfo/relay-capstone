import { Link } from '@tanstack/react-router';
import { useEffect, useRef, type JSX } from 'react';
import type { FlagsResponse } from '@relay/contract';
import { SETTINGS_PAGES, type AdminSectionId } from '../app/settings.js';
import { Loading } from '../components/loading.js';
import { useBootSettings } from '../hooks/use-profile.js';
import { ApiKeysPage } from './api-keys-page.js';
import { InboundWebhooksPage } from './inbound-webhooks-page.js';
import { OutboundWebhooksPage } from './outbound-webhooks-page.js';
import { SchedulesPage } from './schedules-page.js';
import { SecretsPage } from './secrets-page.js';
import { Members } from './settings-page.js';

type AdminPageId = 'admin' | AdminSectionId;

const GROUPS: ReadonlyArray<{ label: string; pages: readonly AdminPageId[] }> = [
  { label: 'Workspace', pages: ['admin'] },
  { label: 'Access', pages: ['members', 'api-keys'] },
  { label: 'Automation', pages: ['secrets', 'inbound-webhooks', 'outbound-webhooks', 'schedules'] },
  { label: 'Limits', pages: ['limits'] },
  { label: 'System', pages: ['system'] },
];

const MANAGEMENT_PAGES = {
  'api-keys': 'API keys',
  secrets: 'secrets',
  'outbound-webhooks': 'outbound webhooks',
} as const;

function isManagementPage(page: AdminPageId): page is keyof typeof MANAGEMENT_PAGES {
  return Object.hasOwn(MANAGEMENT_PAGES, page);
}

const NAV_LINK =
  'block min-h-8 rounded-control border-l-2 border-transparent px-2 py-1 text-fg no-underline hover:bg-hover aria-[current=page]:border-primary aria-[current=page]:bg-subtle aria-[current=page]:font-semibold';

function AdminNav({ writable }: { writable: boolean }): JSX.Element {
  return (
    <nav
      aria-label="Admin"
      className="grid content-start grid-cols-[repeat(auto-fit,minmax(8rem,1fr))] gap-3 rounded-control border border-border bg-surface p-3 lg:grid-cols-1"
    >
      {GROUPS.map(({ label, pages }) => (
        <div key={label} className="min-w-0">
          <h2 className="m-0 px-2 label-caps">{label}</h2>
          <ul className="m-0 list-none p-0" role="list">
            {pages
              .filter((page) => writable || !isManagementPage(page))
              .map((page) => (
                <li key={page}>
                  {page === 'admin' ? (
                    <Link
                      to="/settings/admin"
                      activeOptions={{ exact: true, includeSearch: false }}
                      className={NAV_LINK}
                    >
                      Workspace overview
                    </Link>
                  ) : (
                    <Link
                      to="/settings/admin/$page"
                      params={{ page }}
                      activeOptions={{ exact: true, includeSearch: false }}
                      className={NAV_LINK}
                    >
                      {SETTINGS_PAGES[page]}
                    </Link>
                  )}
                </li>
              ))}
          </ul>
        </div>
      ))}
    </nav>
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
  const settings = useBootSettings();
  const boot = settings.data?.body;
  const profile = boot?.profile;
  const admin = settings.data?.workspaceAdmin === true && !settings.isError;
  const writable = profile === 'production' && admin;
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, [page]);

  const readOnly = profile === 'graded' ? 'Admin is read-only in the graded profile.' : null;
  const profileUnavailable = 'Could not verify the deployment profile.';

  function content(): JSX.Element {
    if (isManagementPage(page) && !writable) {
      if (settings.isPending) return <Loading />;
      return (
        <p>
          {readOnly ??
            (profile === 'production' && !settings.isError
              ? `Only admins and owners can manage ${MANAGEMENT_PAGES[page]}.`
              : profileUnavailable)}
        </p>
      );
    }

    switch (page) {
      case 'admin':
        if (settings.isPending) return <Loading />;
        return (
          <p>
            {writable
              ? 'You can manage this workspace.'
              : 'Your workspace access is read-only here.'}
          </p>
        );
      case 'members':
        return <Members audit={admin} />;
      case 'api-keys':
        return <ApiKeysPage />;
      case 'secrets':
        return <SecretsPage />;
      case 'inbound-webhooks':
        return <InboundWebhooksPage />;
      case 'outbound-webhooks':
        return <OutboundWebhooksPage />;
      case 'schedules':
        return <SchedulesPage writable={writable} />;
      case 'limits':
        return <p>Runtime settings are unavailable in this version.</p>;
      case 'system':
        if (settings.isPending) return <Loading />;
        return boot && (profile === 'graded' || profile === 'production') ? (
          <SystemSettings boot={boot} />
        ) : (
          <p>{profileUnavailable}</p>
        );
    }
  }

  return (
    <div className="grid min-w-0 gap-4 lg:grid-cols-[12rem_minmax(0,1fr)] lg:items-start">
      <AdminNav writable={writable} />
      <section aria-labelledby="admin-title" className="grid min-w-0 max-w-3xl gap-3">
        <h1 id="admin-title" ref={heading} tabIndex={-1} className="m-0">
          {SETTINGS_PAGES[page]}
        </h1>
        {readOnly !== null && !isManagementPage(page) && <p>{readOnly}</p>}
        {content()}
      </section>
    </div>
  );
}
