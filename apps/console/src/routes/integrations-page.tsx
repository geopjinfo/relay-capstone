import type { FlagsResponse } from '@relay/contract';
import type { JSX } from 'react';
import { INTEGRATIONS, integrationStatus, type IntegrationStatus } from '../app/integrations.js';
import { hrefFor } from '../app/router.js';
import { SETTINGS_PAGES } from '../app/settings.js';
import { useWorkspaceRole } from '../app/use-signed-in.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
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

const STATE_STYLES = {
  ready: 'border-success-solid text-success-text',
  off: 'border-border text-fg-muted',
  not_in_profile: 'border-border text-fg-muted',
} as const satisfies Record<IntegrationStatus['state'], string>;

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
    <section aria-labelledby="integrations-title" className="grid gap-4">
      <h1 id="integrations-title" className="m-0">
        Integrations
      </h1>
      <p className="m-0">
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

function IntegrationList({ boot }: { boot: FlagsResponse }): JSX.Element {
  return (
    <ul className="m-0 grid list-none gap-3 p-0 md:grid-cols-2" role="list">
      {INTEGRATIONS.map((integration) => {
        const status = integrationStatus(integration, boot);
        const titleId = `integration-${integration.id}`;
        return (
          <li key={integration.id}>
            <article
              aria-labelledby={titleId}
              className="grid h-full content-start gap-2 rounded-control border border-border bg-surface p-3"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 id={titleId} className="m-0 text-base">
                  {integration.name}
                </h2>
                <span
                  className={`rounded-control border px-2 text-sm ${STATE_STYLES[status.state]}`}
                >
                  {STATE_LABELS[status.state]}
                </span>
              </div>
              <p className="m-0">{integration.summary}</p>
              {status.state === 'off' ? (
                <p className="m-0">To use it: {integration.needs}</p>
              ) : null}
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
              <div className="flex flex-wrap gap-3">
                {status.state === 'ready' && integration.admin !== null ? (
                  <a href={hrefFor({ name: 'settings', page: integration.admin })}>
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
          </li>
        );
      })}
    </ul>
  );
}
