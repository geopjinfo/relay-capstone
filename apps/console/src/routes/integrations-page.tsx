import type { FlagsResponse } from '@relay/contract';
import { useState, type JSX } from 'react';
import { INTEGRATIONS, integrationStatus, type IntegrationStatus } from '../app/integrations.js';
import { hrefFor } from '../app/router.js';
import { SETTINGS_PAGES } from '../app/settings.js';
import { useWorkspaceRole } from '../app/use-signed-in.js';
import { buttonClass } from '../components/button.js';
import { EmptyState } from '../components/empty-state.js';
import { ErrorBanner } from '../components/error-banner.js';
import { IntegrationMark } from '../components/integration-mark.js';
import { PageHeader } from '../components/page-header.js';
import { Loading } from '../components/loading.js';
import { Panel } from '../components/panel.js';
import { TechnicalDetails } from '../components/technical-details.js';
import { useBootFlagsQuery } from '../hooks/use-profile.js';
import { ConsentConnections, type ConsentReturn } from './consent-connections.js';
import { ImportedApis } from './imported-apis.js';
import { canEditKnowledge, KnowledgeBases } from './knowledge-bases.js';

const STATE_LABELS = {
  ready: 'Ready',
  off: 'Off',
  not_in_profile: 'Not in this deployment',
} as const satisfies Record<IntegrationStatus['state'], string>;

/** Each state in the status chip colours (the preview's Connected, Needs setup, Available). */
const STATE_CHIP = {
  ready: 'succeeded',
  off: 'waiting_approval',
  not_in_profile: 'cancelled',
} as const satisfies Record<IntegrationStatus['state'], string>;

/** Whether an integration matches the search, by name or what it does; case is ignored. */
export function matchesIntegration(
  integration: { readonly name: string; readonly summary: string },
  query: string,
): boolean {
  const q = query.trim().toLowerCase();
  return q === '' || `${integration.name} ${integration.summary}`.toLowerCase().includes(q);
}

const CONNECTIONS = INTEGRATIONS.find((i) => i.id === 'connections');
// Imported specs are listed only where the api serves them (REQ-493, REQ-495).
const OPENAPI_IMPORT = { flags: ['RELAY_OPENAPI_IMPORT'] } as const;
// Bases are listed only where the api serves them (REQ-475).
const KNOWLEDGE = { flags: ['RELAY_KNOWLEDGE_BASE'] } as const;

export function IntegrationsPage(props: { back?: ConsentReturn }): JSX.Element {
  // The shell reads the same flags; one parsed cache entry serves both.
  const boot = useBootFlagsQuery();
  const role = useWorkspaceRole();
  // Only admins may sign connections in, and only where connections are on: anyone else would
  // get a 403 or 404 for the list (REQ-466 part three).
  const consent =
    boot.data !== undefined &&
    CONNECTIONS !== undefined &&
    integrationStatus(CONNECTIONS, boot.data).state === 'ready' &&
    (role === 'owner' || role === 'admin');
  // settings:manage, which a mark upload needs, is the owner's and admin's (REQ-511).
  const canEditMarks = role === 'owner' || role === 'admin';
  return (
    <section aria-labelledby="integrations-title" className="grid min-w-0 gap-4">
      <PageHeader
        titleId="integrations-title"
        title="Integrations"
        eyebrow={boot.data === undefined ? 'Build' : countsText(boot.data)}
      />
      <p className="m-0 -mt-2">
        What Relay can connect to, whether it is ready here, and where to set it up.
      </p>
      {boot.isPending ? (
        <Loading />
      ) : boot.isError ? (
        <ErrorBanner error={boot.error} onRetry={() => void boot.refetch()} />
      ) : (
        <IntegrationList boot={boot.data} />
      )}
      {boot.data !== undefined && integrationStatus(OPENAPI_IMPORT, boot.data).state === 'ready' ? (
        <ImportedApis canEditMarks={canEditMarks} />
      ) : null}
      {boot.data !== undefined && integrationStatus(KNOWLEDGE, boot.data).state === 'ready' ? (
        <KnowledgeBases canEdit={canEditKnowledge(role)} />
      ) : null}
      {consent && <ConsentConnections back={props.back ?? {}} />}
    </section>
  );
}

type IntegrationEntry = {
  readonly integration: (typeof INTEGRATIONS)[number];
  readonly status: IntegrationStatus;
};

/** "5 ready · 7 more": the eyebrow's count of what is ready here and what isn't yet. */
function countsText(boot: FlagsResponse): string {
  const ready = INTEGRATIONS.filter((i) => integrationStatus(i, boot).state === 'ready').length;
  return `${String(ready)} ready · ${String(INTEGRATIONS.length - ready)} more`;
}

function IntegrationList({ boot }: { boot: FlagsResponse }): JSX.Element {
  const [query, setQuery] = useState('');
  const entries = INTEGRATIONS.filter((integration) => matchesIntegration(integration, query)).map(
    (integration) => ({
      integration,
      status: integrationStatus(integration, boot),
    }),
  );
  const connected = entries.filter(({ status }) => status.state === 'ready');
  const catalog = entries.filter(({ status }) => status.state !== 'ready');

  return (
    <div className="grid gap-4">
      <input
        type="search"
        aria-label="Search integrations"
        placeholder="Search integrations"
        className="w-full max-w-sm"
        value={query}
        onChange={(e) => {
          setQuery(e.currentTarget.value);
        }}
      />
      {entries.length === 0 ? (
        <EmptyState title="No integration matches">
          Nothing is called “{query.trim()}”. Try another word, or clear the search.
        </EmptyState>
      ) : null}
      {connected.length > 0 ? (
        <IntegrationGroup title="Connected" titleId="integrations-connected" items={connected} />
      ) : null}
      {catalog.length > 0 ? (
        <IntegrationGroup title="Catalog" titleId="integrations-catalog" items={catalog} />
      ) : null}
    </div>
  );
}

function IntegrationGroup({
  title,
  titleId,
  items,
}: {
  title: string;
  titleId: string;
  items: readonly IntegrationEntry[];
}): JSX.Element {
  return (
    <Panel
      title={title}
      titleId={titleId}
      actions={
        <span className="rounded-control border border-border px-2 text-sm text-fg-muted">
          {items.length}
        </span>
      }
    >
      <ul
        className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(15rem,1fr))] gap-3 p-0"
        role="list"
      >
        {items.map(({ integration, status }) => (
          <li key={integration.id}>
            <IntegrationCard integration={integration} status={status} />
          </li>
        ))}
      </ul>
    </Panel>
  );
}

function IntegrationCard({
  integration,
  status,
}: {
  integration: (typeof INTEGRATIONS)[number];
  status: IntegrationStatus;
}): JSX.Element {
  const titleId = `integration-${integration.id}`;
  return (
    <article
      aria-labelledby={titleId}
      className="grid h-full grid-rows-[auto_1fr_auto] gap-3 rounded-control border border-border bg-surface p-3.5 transition-shadow hover:shadow-card"
    >
      <div className="flex items-start gap-2.5">
        <IntegrationMark name={integration.name} size="lg" />
        <h3 id={titleId} className="m-0 min-w-0 flex-1 self-center text-sm font-semibold">
          {integration.name}
        </h3>
        <span
          className="status-badge inline-flex shrink-0 items-center"
          data-status={STATE_CHIP[status.state]}
          data-labelled=""
        >
          {STATE_LABELS[status.state]}
        </span>
      </div>
      <div className="grid content-start gap-2 text-sm">
        <p className="m-0">{integration.summary}</p>
        {status.state === 'off' ? <p className="m-0">To use it: {integration.needs}</p> : null}
        {status.state === 'not_in_profile' ? (
          <p className="m-0 text-fg-muted">
            This deployment runs the graded profile, which leaves it out.
          </p>
        ) : null}
        {integration.flags.length > 0 ? (
          <TechnicalDetails about={integration.name}>
            <dl className="m-0 grid gap-1 text-sm">
              <div>
                <dt className="inline text-fg-muted">Flags: </dt>
                <dd className="inline m-0 font-mono wrap-anywhere">
                  {integration.flags.join(', ')}
                </dd>
              </div>
              {status.state === 'off' ? (
                <div>
                  <dt className="inline text-fg-muted">Still off: </dt>
                  <dd className="inline m-0 font-mono wrap-anywhere">
                    {status.missing.join(', ')}
                  </dd>
                </div>
              ) : null}
            </dl>
          </TechnicalDetails>
        ) : null}
        {status.state === 'ready' && integration.adminsOnly ? (
          <p className="m-0 text-sm text-fg-muted">Admins and owners manage it.</p>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-3 text-sm">
        {status.state === 'ready' && integration.admin !== null ? (
          <a
            href={hrefFor({ name: 'settings', page: integration.admin })}
            className={buttonClass('secondary')}
          >
            Open {SETTINGS_PAGES[integration.admin]}{' '}
            <span className="visually-hidden">in Admin</span>
          </a>
        ) : null}
        <a href={integration.docs} target="_blank" rel="noreferrer">
          How it works<span className="visually-hidden">: {integration.name}</span>{' '}
          <span className="visually-hidden">(opens in a new tab)</span>
        </a>
      </div>
    </article>
  );
}
