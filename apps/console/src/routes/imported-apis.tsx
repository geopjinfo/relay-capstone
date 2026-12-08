import type { JSX } from 'react';
import { hrefFor } from '../app/router.js';
import { useSignedIn } from '../app/use-signed-in.js';
import { ErrorBanner } from '../components/error-banner.js';
import { IntegrationMark } from '../components/integration-mark.js';
import { Loading } from '../components/loading.js';
import { RelativeTime } from '../components/relative-time.js';
import { markFilesOf, useIntegrations } from '../hooks/use-integrations.js';
import { IntegrationMarkEditor } from './integration-mark-editor.js';

/**
 * The OpenAPI specs imported into this workspace (REQ-493), each with a link to what changed in
 * its latest import (REQ-495), and its uploaded mark (REQ-511). Shown only where the import flag
 * is on; `canEditMarks` for the roles the api lets upload one.
 */
export function ImportedApis(props: { canEditMarks?: boolean }): JSX.Element {
  const list = useIntegrations();
  // A token tab can't send its token with an <img>, so the files would only 401.
  const signedIn = useSignedIn();
  return (
    <section aria-labelledby="imported-apis-title" className="grid gap-3">
      <h2 id="imported-apis-title" className="m-0 text-lg">
        Imported APIs
      </h2>
      {list.isPending ? (
        <Loading />
      ) : list.isError ? (
        <ErrorBanner error={list.error} onRetry={() => void list.refetch()} />
      ) : list.data.integrations.length === 0 ? (
        <p className="m-0 text-fg-muted">
          No OpenAPI spec is imported yet. Import one with{' '}
          <code>PUT /integrations/&#123;name&#125;</code>.
        </p>
      ) : (
        <ul className="m-0 grid list-none gap-2 p-0" role="list">
          {list.data.integrations.map((i) => (
            <li
              key={i.name}
              className="flex flex-wrap items-baseline justify-between gap-2 rounded-control border border-border bg-surface p-3"
            >
              <div className="grid gap-1">
                <span className="flex items-center gap-2">
                  <IntegrationMark
                    name={i.name}
                    size="md"
                    files={signedIn ? markFilesOf(i) : null}
                  />
                  <span className="font-mono wrap-anywhere">{i.name}</span>
                </span>
                <span className="text-sm text-fg-muted">
                  {i.title}, version {i.current_version}, {i.operation_count}{' '}
                  {i.operation_count === 1 ? 'operation' : 'operations'}, updated{' '}
                  <RelativeTime value={i.updated_at} now={list.dataUpdatedAt} />
                </span>
              </div>
              {i.current_version > 1 ? (
                <a
                  href={hrefFor({
                    name: 'integration_changes',
                    integration: i.name,
                    from: null,
                    to: null,
                  })}
                >
                  What changed <span className="visually-hidden">in {i.name}</span>
                </a>
              ) : (
                <span className="text-sm text-fg-muted">One version so far</span>
              )}
              {props.canEditMarks === true && (
                <IntegrationMarkEditor name={i.name} hasMark={i.mark !== undefined} />
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
