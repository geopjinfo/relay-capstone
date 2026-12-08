import type { Workflow } from '@relay/contract';
import { useId, useRef, useState, type JSX, type SubmitEvent } from 'react';
import { ApiError } from '../api/api-fetch.js';
import { Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { Time } from '../components/time.js';
import { useSecretBindings } from '../hooks/use-secret-bindings.js';
import { useSecrets } from '../hooks/use-secrets.js';
import { referencedSecretNames, TENANT } from './tenant-secret-names.js';

const FIELD = 'min-w-0 font-sans text-sm tracking-normal normal-case';

/**
 * Per-tenant secret bindings on a workflow (REQ-384, D-1831): which workspace secret a run
 * started by a tenant's API key sends in place of each name the definition references. Shown
 * only in production with `RELAY_SECRET_BINDINGS` on; the api checks the role on save.
 */
export function TenantSecrets(props: { workflow: Workflow }): JSX.Element {
  const { workflow } = props;
  const names = referencedSecretNames(workflow.definition);
  const { bindings, save } = useSecretBindings(workflow.id);
  const { secrets } = useSecrets();
  const [tenant, setTenant] = useState('');
  const [map, setMap] = useState<Record<string, string>>({});
  const [invalid, setInvalid] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const tenantInput = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const hintId = useId();

  const choices = (secrets.data ?? [])
    .filter((s) => s.current_version !== null)
    .map((s) => s.name)
    .sort();

  function edit(target: string, current: Readonly<Record<string, string>>): void {
    setTenant(target);
    setMap({ ...current });
    setInvalid(null);
    setSaved(null);
    tenantInput.current?.focus();
  }

  function submit(event: SubmitEvent<HTMLFormElement>): void {
    event.preventDefault();
    const label = tenant.trim();
    if (!TENANT.test(label)) {
      setInvalid('Enter a tenant: lower case letters, digits, _ or -, at most 64.');
      return;
    }
    setInvalid(null);
    setSaved(null);
    const chosen = Object.fromEntries(
      names.flatMap((n) => {
        const bound = map[n];
        return bound === undefined || bound === '' ? [] : [[n, bound] as const];
      }),
    );
    save.mutate(
      { tenant: label, bindings: chosen },
      {
        onSuccess: () => {
          setSaved(
            Object.keys(chosen).length === 0
              ? `Removed the bindings for ${label}.`
              : `Saved the bindings for ${label}.`,
          );
        },
      },
    );
  }

  let body: JSX.Element;
  if (bindings.isPending) body = <Loading />;
  else if (bindings.error instanceof ApiError && bindings.error.status === 403)
    body = <p className="m-0">You can't view tenant secrets for this workflow.</p>;
  else if (bindings.data === undefined)
    body = (
      <ErrorBanner
        error={bindings.error}
        onRetry={() => {
          void bindings.refetch();
        }}
      />
    );
  else
    body = (
      <>
        {bindings.data.length === 0 ? (
          <p className="m-0">No tenant has its own secrets on this workflow.</p>
        ) : (
          <div className="table-scroll" role="region" aria-label="Tenant bindings" tabIndex={0}>
            <table>
              <thead>
                <tr>
                  <th scope="col">Tenant</th>
                  <th scope="col">Sends</th>
                  <th scope="col">Updated</th>
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {bindings.data.map((t) => (
                  <tr key={t.tenant}>
                    <th scope="row">
                      <code>{t.tenant}</code>
                    </th>
                    <td>
                      <ul className="m-0 grid list-none gap-1 p-0">
                        {Object.entries(t.bindings).map(([name, bound]) => (
                          <li key={name}>
                            <code>{bound}</code> for <code>{name}</code>
                          </li>
                        ))}
                      </ul>
                    </td>
                    <td>
                      <Time value={t.updated_at} /> by {t.updated_by}
                    </td>
                    <td>
                      <Button
                        variant="secondary"
                        onClick={() => {
                          edit(t.tenant, t.bindings);
                        }}
                      >
                        Edit<span className="sr-only"> {t.tenant}</span>
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {names.length === 0 ? (
          <p className="m-0">This workflow references no secrets, so there is nothing to bind.</p>
        ) : (
          <form
            onSubmit={submit}
            aria-describedby={hintId}
            className="grid gap-2 rounded-control border border-border bg-surface p-3"
          >
            <p id={hintId} className="m-0 text-sm">
              Pick the secret this tenant’s runs send for each name. Leave every name on the
              workspace secret to remove the tenant.
            </p>
            <label className="grid max-w-72 gap-1 label-caps">
              Tenant
              <input
                ref={tenantInput}
                className={FIELD}
                name="tenant"
                maxLength={64}
                autoComplete="off"
                value={tenant}
                onChange={(event) => {
                  setTenant(event.currentTarget.value);
                }}
              />
            </label>
            {names.map((name) => (
              <label key={name} className="grid max-w-72 gap-1 label-caps">
                {`Sends for ${name}`}
                <select
                  className={FIELD}
                  value={map[name] ?? ''}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setMap((m) => ({ ...m, [name]: value }));
                  }}
                >
                  <option value="">Workspace secret {name}</option>
                  {choices.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </label>
            ))}
            {invalid !== null && <p role="alert">{invalid}</p>}
            {save.isError && <ErrorBanner error={save.error} />}
            {secrets.isError && <ErrorBanner error={secrets.error} />}
            <p aria-live="polite" className="m-0 text-sm">
              {saved}
            </p>
            <Button type="submit" className="justify-self-start" disabled={save.isPending}>
              Save tenant secrets
            </Button>
          </form>
        )}
      </>
    );

  return (
    <section aria-labelledby={titleId} className="grid gap-2">
      <h2 id={titleId}>Tenant secrets</h2>
      <p className="m-0 text-sm">
        A run started by a tenant’s API key sends the secret bound here in place of the one the
        workflow names. A tenant without a binding that another tenant has is refused.
      </p>
      {body}
    </section>
  );
}
