import type { ApiKey, ApiKeyScope } from '@relay/contract';
import { useEffect, useRef, useState, type JSX, type SubmitEvent } from 'react';
import { ApiError } from '../api/api-fetch.js';
import { API_KEY_CREATION, confirmLeavingDuringKeyCreation } from '../app/settings.js';
import { Button } from '../components/button.js';
import { ConfirmDialog } from '../components/confirm-dialog.js';
import { CopyButton } from '../components/copy-button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { Time } from '../components/time.js';
import { useCredentialNavigationGuard } from '../hooks/use-credential-navigation-guard.js';
import { useApiKeys } from '../hooks/use-api-keys.js';
import { secretBindingsEnabled, useBootFlags } from '../hooks/use-profile.js';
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
          className="grid gap-2 rounded-control border border-border-strong bg-surface p-3"
        >
          <h2
            id="issued-key"
            ref={notice}
            tabIndex={-1}
            aria-describedby="issued-key-warning"
            className="m-0"
          >
            API key created
          </h2>
          <p id="issued-key-warning" className="m-0">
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
        <form
          onSubmit={submit}
          className="grid gap-2 rounded-control border border-border bg-surface p-3"
        >
          <label className="grid max-w-72 gap-1 label-caps">
            Key name
            <input
              className="min-w-0 font-sans text-sm tracking-normal normal-case"
              name="name"
              maxLength={100}
              required
            />
          </label>
          <label className="grid max-w-72 gap-1 label-caps">
            Expires (optional, local time)
            <input
              className="min-w-0 font-sans text-sm tracking-normal normal-case"
              name="expiry"
              type="datetime-local"
            />
          </label>
          {tenants && (
            <label className="grid max-w-72 gap-1 label-caps">
              Tenant (optional, can’t be changed later)
              <input
                className="min-w-0 font-sans text-sm tracking-normal normal-case"
                name="tenant"
                maxLength={64}
                autoComplete="off"
              />
            </label>
          )}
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
          <Button type="submit" className="justify-self-start" disabled={create.isPending}>
            Create API key
          </Button>
        </form>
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
      {keys.data.length === 0 && <p>No API keys yet.</p>}
      <ul className="grid gap-2">
        {keys.data.map((key) => (
          <li
            key={key.id}
            className="min-w-0 rounded-control border border-border bg-surface p-3 wrap-anywhere"
          >
            <h2 className="m-0 text-base">{key.name}</h2>
            <code>{key.prefix}</code>
            <p>{key.scopes.join(', ')}</p>
            {key.tenant !== undefined && (
              <p>
                Tenant <code>{key.tenant}</code>
              </p>
            )}
            <p>
              Created <Time value={key.created_at} /> · Last used{' '}
              <Time value={key.last_used_at} empty="Never" />
            </p>
            <p>
              Expires <Time value={key.expires_at} empty="Never" />
            </p>
            <div className="flex flex-wrap items-center gap-2">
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
                  variant="secondary"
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
          </li>
        ))}
      </ul>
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
