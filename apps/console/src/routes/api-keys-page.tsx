import type { ApiKey, ApiKeyScope } from '@relay/contract';
import { useEffect, useRef, useState, type JSX, type SubmitEvent } from 'react';
import { ApiError } from '../api/api-fetch.js';
import { API_KEY_CREATION, confirmLeavingDuringKeyCreation } from '../app/settings.js';
import { Button } from '../components/button.js';
import { ConfirmDialog } from '../components/confirm-dialog.js';
import { CopyButton } from '../components/copy-button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { Panel, PANEL_PAD } from '../components/panel.js';
import { Time } from '../components/time.js';
import { useCredentialNavigationGuard } from '../hooks/use-credential-navigation-guard.js';
import { useApiKeys } from '../hooks/use-api-keys.js';
import { secretBindingsEnabled, useBootFlags } from '../hooks/use-profile.js';
import { SETTINGS_INPUT, SETTINGS_LABEL } from './settings-controls.js';
import { TENANT } from './tenant-secret-names.js';

const SCOPES = {
  'workflows:read': true,
  'workflows:write': true,
  'runs:read': true,
  'runs:write': true,
  'approvals:read': true,
  'approvals:decide': true,
  'settings:manage': true,
} satisfies Record<ApiKeyScope, true>;

function isScope(value: string): value is ApiKeyScope {
  return Object.hasOwn(SCOPES, value);
}

export function ApiKeysPage(): JSX.Element {
  const [issued, setIssued] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ApiKey | null>(null);
  const [invalid, setInvalid] = useState<string | null>(null);
  const notice = useRef<HTMLHeadingElement>(null);
  const visit = useRef<symbol | null>(null);
  useEffect(() => {
    if (issued !== null) notice.current?.focus();
  }, [issued]);
  useEffect(() => {
    function startVisit(): void {
      visit.current ??= Symbol();
    }
    function leaveDocument(): void {
      // A cached document may return on Back, but its one-time key belongs to the old visit.
      visit.current = null;
      setIssued(null);
    }
    startVisit();
    window.addEventListener('pagehide', leaveDocument);
    window.addEventListener('pageshow', startVisit);
    return () => {
      visit.current = null;
      window.removeEventListener('pagehide', leaveDocument);
      window.removeEventListener('pageshow', startVisit);
    };
  }, []);
  // A key's tenant picks whose bound secrets its runs send (REQ-384); production only.
  const tenants = secretBindingsEnabled(useBootFlags());
  useCredentialNavigationGuard(API_KEY_CREATION, confirmLeavingDuringKeyCreation);
  const revokeTarget = useRef<HTMLButtonElement>(null);
  const { keys, create, revoke } = useApiKeys(
    () => visit.current,
    (key, startedDuring) => {
      // Keep the one-time value out of React Query and browser storage.
      if (startedDuring !== null && startedDuring === visit.current) setIssued(key);
    },
  );

  function submit(event: SubmitEvent<HTMLFormElement>): void {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const value = fields.get('name');
    const name = typeof value === 'string' ? value.trim() : '';
    const scopes = fields.getAll('scope').filter((v) => typeof v === 'string' && isScope(v));
    if (name === '' || scopes.length === 0) {
      setInvalid('Enter a key name and choose at least one scope.');
      return;
    }
    const expiry = fields.get('expiry');
    const date = typeof expiry === 'string' && expiry !== '' ? new Date(expiry) : null;
    if (date !== null && !Number.isFinite(date.getTime())) {
      setInvalid('Enter a valid expiry date and time.');
      return;
    }
    const rawTenant = fields.get('tenant');
    const tenant = tenants && typeof rawTenant === 'string' ? rawTenant.trim() : '';
    if (tenant !== '' && !TENANT.test(tenant)) {
      setInvalid('Enter a tenant of lower case letters, digits, _ or -, at most 64.');
      return;
    }
    setInvalid(null);
    create.mutate({
      name,
      scopes,
      ...(date === null ? {} : { expires_at: date.toISOString() }),
      ...(tenant === '' ? {} : { tenant }),
    });
  }

  if (keys.isPending) return <Loading />;
  if (keys.error instanceof ApiError && keys.error.status === 403)
    return <p>Only admins and owners can manage API keys.</p>;
  if (keys.error instanceof ApiError && keys.error.status === 404)
    return <p>API keys are unavailable in this environment.</p>;
  if (keys.data === undefined)
    return (
      <ErrorBanner
        error={keys.error}
        onRetry={() => {
          void keys.refetch();
        }}
      />
    );

  return (
    <>
      {issued !== null && (
        <section
          aria-labelledby="issued-key"
          className="grid gap-2 rounded-control border border-border-strong bg-subtle p-4"
        >
          <h2
            id="issued-key"
            ref={notice}
            tabIndex={-1}
            aria-describedby="issued-key-warning"
            className="m-0 text-sm font-semibold"
          >
            API key created
          </h2>
          <p id="issued-key-warning" className="m-0 text-sm text-fg-muted">
            Copy this key now. You can only view it here once.
          </p>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <code className="break-all">{issued}</code>
            <CopyButton value={issued} label="Copy API key" />
          </div>
          <Button
            className="justify-self-start"
            onClick={() => {
              setIssued(null);
            }}
          >
            Done
          </Button>
        </section>
      )}
      {issued === null && (
        <Panel
          titleId="create-api-key-title"
          title="Create an API key"
          actions={
            <Button type="submit" form="create-api-key-form" disabled={create.isPending}>
              Create API key
            </Button>
          }
        >
          <form id="create-api-key-form" onSubmit={submit} className="grid gap-3">
            <div className="flex flex-wrap items-end gap-3">
              <label className={SETTINGS_LABEL}>
                Key name
                <input className={SETTINGS_INPUT} name="name" maxLength={100} required />
              </label>
              <label className={SETTINGS_LABEL}>
                Expires (optional, local time)
                <input className={SETTINGS_INPUT} name="expiry" type="datetime-local" />
              </label>
              {tenants && (
                <label className={SETTINGS_LABEL}>
                  Tenant (optional, can’t be changed later)
                  <input
                    className={SETTINGS_INPUT}
                    name="tenant"
                    maxLength={64}
                    autoComplete="off"
                  />
                </label>
              )}
            </div>
            <fieldset className="flex min-w-0 flex-wrap gap-x-4 gap-y-1">
              <legend className="label-caps">Scopes</legend>
              {Object.keys(SCOPES).map((scope) => (
                <label key={scope} className="inline-flex items-center gap-1 text-sm">
                  <input type="checkbox" name="scope" value={scope} />
                  {scope}
                </label>
              ))}
            </fieldset>
            {invalid !== null && <p role="alert">{invalid}</p>}
            {create.isError && <ErrorBanner error={create.error} />}
          </form>
        </Panel>
      )}
      {keys.isError && (
        <ErrorBanner
          error={keys.error}
          onRetry={() => {
            void keys.refetch();
          }}
        />
      )}
      {revoke.isError && <ErrorBanner error={revoke.error} />}
      <Panel
        titleId="api-keys-title"
        title={
          <>
            <span aria-hidden="true">API keys</span>
            <span className="sr-only">API keys list</span>
          </>
        }
        flush
      >
        {keys.data.length === 0 ? (
          <p className={PANEL_PAD}>No API keys yet.</p>
        ) : (
          <div className="table-scroll" role="region" aria-label="API keys table" tabIndex={0}>
            <table className="w-full border-collapse text-left">
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Scopes</th>
                  <th scope="col">Created</th>
                  <th scope="col">Last used</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {keys.data.map((key) => (
                  <tr key={key.id} className="border-t border-border">
                    <th scope="row" className="py-2.5 pr-3 font-mono font-medium">
                      <span className="wrap-anywhere">{key.name}</span>
                      <span className="block font-sans text-sm font-normal text-fg-muted">
                        <code>{key.prefix}</code>
                      </span>
                      {key.tenant !== undefined && (
                        <span className="block font-sans text-sm font-normal text-fg-muted">
                          Tenant <code>{key.tenant}</code>
                        </span>
                      )}
                    </th>
                    <td className="py-2.5 pr-3">
                      <div className="flex flex-wrap gap-1">
                        {key.scopes.map((scope) => (
                          <span
                            key={scope}
                            className="inline-flex rounded-control border border-border bg-subtle px-1.5 py-0.5 font-mono text-xs"
                          >
                            {scope}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="py-2.5 pr-3">
                      <Time value={key.created_at} />
                      <span className="block text-sm text-fg-muted">
                        Expires <Time value={key.expires_at} empty="Never" />
                      </span>
                    </td>
                    <td className="py-2.5 pr-3">
                      <Time value={key.last_used_at} empty="Never" />
                    </td>
                    <td className="py-2.5 pr-3">
                      <div className="flex flex-wrap items-center justify-end gap-2">
                        <a
                          aria-label={`Audit history for ${key.name}`}
                          href={`#/settings/audit?${new URLSearchParams({ area: 'api_keys', target: key.id }).toString()}`}
                        >
                          Audit history
                        </a>
                        {key.revoked_at !== null ? (
                          <span role="status">Revoked</span>
                        ) : (
                          <Button
                            variant="ghost"
                            disabled={revoke.isPending}
                            aria-label={`Revoke ${key.name}`}
                            onClick={(event) => {
                              revokeTarget.current = event.currentTarget;
                              setConfirm(key);
                            }}
                          >
                            Revoke
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      <ConfirmDialog
        copy={
          confirm === null
            ? null
            : {
                title: 'Revoke API key?',
                description: (
                  <span className="wrap-anywhere">
                    Requests using {confirm.name} will stop working immediately. A revoked key can't
                    be restored; callers need a new one.
                  </span>
                ),
                confirm: 'Revoke',
                destructive: true,
                typeToConfirm: confirm.name,
              }
        }
        onCancel={() => {
          setConfirm(null);
          revokeTarget.current?.focus();
        }}
        onConfirm={() => {
          if (confirm === null) return;
          revoke.mutate(confirm.id);
          setConfirm(null);
        }}
      />
    </>
  );
}
