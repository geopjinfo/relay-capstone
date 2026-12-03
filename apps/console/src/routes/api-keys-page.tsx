import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import type { ApiKey, ApiKeyScope, CreateApiKeyRequest } from '@relay/contract';
import { useEffect, useRef, useState, type JSX, type SubmitEvent } from 'react';
import { useApi } from '../api/api-context.js';
import { ApiError } from '../api/api-fetch.js';
import { createApiKey, listApiKeys, revokeApiKey } from '../api/endpoints.js';
import { API_KEY_CREATION, confirmLeavingDuringKeyCreation } from '../app/settings.js';
import { Button } from '../components/button.js';
import { ConfirmDialog } from '../components/confirm-dialog.js';
import { CopyButton } from '../components/copy-button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { Time } from '../components/time.js';
import { queryKeys } from '../hooks/query-keys.js';

const SCOPES = {
  'workflows:read': true,
  'workflows:write': true,
  'runs:read': true,
  'runs:write': true,
  'approvals:read': true,
  'approvals:decide': true,
} satisfies Record<ApiKeyScope, true>;

function isScope(value: string): value is ApiKeyScope {
  return Object.hasOwn(SCOPES, value);
}

export function ApiKeysPage(): JSX.Element {
  const { client } = useApi();
  const cache = useQueryClient();
  const { history } = useRouter();
  const queryKey = queryKeys.apiKeys();
  const keys = useQuery({ queryKey, queryFn: ({ signal }) => listApiKeys(client, signal) });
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
  useEffect(() => {
    const unblock = history.block({
      blockerFn: ({ currentLocation, nextLocation }) =>
        currentLocation.href !== nextLocation.href && !confirmLeavingDuringKeyCreation(cache),
      enableBeforeUnload: () => cache.isMutating(API_KEY_CREATION) > 0,
    });
    function followHashLink(event: MouseEvent): void {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        cache.isMutating(API_KEY_CREATION) === 0
      )
        return;
      const link = event.target instanceof Element ? event.target.closest('a[href^="#/"]') : null;
      if (!(link instanceof HTMLAnchorElement) || (link.target !== '' && link.target !== '_self'))
        return;
      // Bare hash links change the address before the router can block them.
      event.preventDefault();
      history.push(link.hash.slice(1));
    }
    document.addEventListener('click', followHashLink);
    return () => {
      unblock();
      document.removeEventListener('click', followHashLink);
    };
  }, [cache, history]);
  const revokeTarget = useRef<HTMLButtonElement>(null);
  const refresh = () => {
    void cache.invalidateQueries({ queryKey });
    void cache.invalidateQueries({ queryKey: queryKeys.audit() });
  };
  const create = useMutation({
    ...API_KEY_CREATION,
    mutationFn: async (body: CreateApiKeyRequest) => {
      const startedDuring = visit.current;
      const created = await createApiKey(client, body);
      // Keep the one-time value out of React Query and browser storage.
      if (startedDuring !== null && startedDuring === visit.current) setIssued(created.key);
    },
    onSuccess: refresh,
  });
  const revoke = useMutation({
    mutationFn: (id: string) => revokeApiKey(client, id),
    onSuccess: (updated) => {
      cache.setQueryData(queryKey, (current: typeof keys.data) =>
        current === undefined
          ? undefined
          : current.map((key) => (key.id === updated.id ? updated : key)),
      );
      refresh();
    },
  });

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
    setInvalid(null);
    create.mutate({ name, scopes, ...(date === null ? {} : { expires_at: date.toISOString() }) });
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
                    Requests using {confirm.name} will stop working immediately.
                  </span>
                ),
                confirm: 'Revoke',
                destructive: true,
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
