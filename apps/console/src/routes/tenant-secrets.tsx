import type { TenantSecretBindings, Workflow } from '@relay/contract';
import { useId, useRef, useState, type JSX, type SubmitEvent } from 'react';
import { Button } from '../components/button.js';
import { ConfirmDialog } from '../components/confirm-dialog.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { Time } from '../components/time.js';
import { useSecretBindings } from '../hooks/use-secret-bindings.js';
import { useSecrets } from '../hooks/use-secrets.js';
import { isForbidden } from './settings-controls.js';
import { referencedSecretNames, TENANT } from './tenant-secret-names.js';

const FIELD = 'min-w-0 font-sans text-sm tracking-normal normal-case';

type Bindings = Readonly<Record<string, string>>;

function onlyChosen(names: readonly string[], map: Bindings): Record<string, string> {
  return Object.fromEntries(
    names.flatMap((n) => {
      const bound = map[n];
      return bound === undefined || bound === '' ? [] : [[n, bound] as const];
    }),
  );
}

/**
 * Per-tenant secret bindings on a workflow (REQ-384, D-1831): which workspace secret a run
 * started by a tenant's API key sends in place of each name the definition references. Shown
 * only in production with `RELAY_SECRET_BINDINGS` on. The list needs `workflows:read`; the
 * form needs `secrets:manage`, so without it the list stays read-only.
 */
export function TenantSecrets(props: { workflow: Workflow }): JSX.Element {
  const { workflow } = props;
  const names = referencedSecretNames(workflow.definition);
  const { bindings, save } = useSecretBindings(workflow.id);
  const { secrets } = useSecrets();
  const [tenant, setTenant] = useState('');
  const [map, setMap] = useState<Bindings>({});
  const [invalid, setInvalid] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  // The listed tenant whose map the form holds, so leaving that name drops its picks.
  const [loadedFrom, setLoadedFrom] = useState<string | null>(null);
  // Unsaved picks per listed tenant, so a typo in its name and back doesn't reload the server's map.
  const [drafts, setDrafts] = useState<Readonly<Record<string, Bindings>>>({});
  const tenantInput = useRef<HTMLInputElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const hintId = useId();
  const tenantError = useId();

  const listed = bindings.data ?? [];
  const find = (label: string): TenantSecretBindings | undefined =>
    listed.find((t) => t.tenant === label);
  const active = new Set(
    (secrets.data ?? []).filter((s) => s.current_version !== null).map((s) => s.name),
  );
  const choices = [...active].sort();

  function load(label: string, current: Bindings, from: string | null): void {
    setTenant(label);
    setMap({ ...current });
    setLoadedFrom(from);
  }

  function clearMessages(): void {
    setInvalid(null);
    setSaved(null);
    save.reset();
  }

  function edit(target: TenantSecretBindings): void {
    clearMessages();
    load(target.tenant, target.bindings, target.tenant);
    tenantInput.current?.focus();
  }

  function send(label: string, chosen: Record<string, string>): void {
    save.mutate(
      { tenant: label, bindings: chosen },
      {
        onSuccess: () => {
          // A fresh form, so the next tenant never inherits this one's picks.
          load('', {}, null);
          setDrafts({});
          setSaved(
            Object.keys(chosen).length === 0
              ? `Removed the bindings for ${label}.`
              : `Saved the bindings for ${label}.`,
          );
        },
      },
    );
  }

  function submit(event: SubmitEvent<HTMLFormElement>): void {
    event.preventDefault();
    clearMessages();
    const label = tenant.trim();
    if (!TENANT.test(label)) {
      setInvalid('Enter a tenant: lower case letters, digits, _ or -, at most 64.');
      tenantInput.current?.focus();
      return;
    }
    const chosen = onlyChosen(names, map);
    if (Object.keys(chosen).length === 0) {
      if (find(label) === undefined) {
        setInvalid(`Pick at least one secret for ${label}.`);
        return;
      }
      // An empty map deletes the tenant, and its runs may then be refused: ask first.
      setRemoving(label);
      return;
    }
    send(label, chosen);
  }

  function boundByOthers(name: string, label: string): boolean {
    return listed.some((t) => t.tenant !== label && Object.hasOwn(t.bindings, name));
  }

  function section(body: JSX.Element): JSX.Element {
    return (
      <section aria-labelledby={titleId} className="grid gap-2">
        <h2 id={titleId}>Tenant secrets</h2>
        <p className="m-0 text-sm">
          A run started by a tenant’s API key sends the secret bound here in place of the one the
          workflow names.
        </p>
        {body}
      </section>
    );
  }

  if (bindings.isPending) return section(<Loading />);
  if (bindings.data === undefined)
    return section(
      isForbidden(bindings.error) ? (
        <p className="m-0">You can’t view tenant secrets for this workflow.</p>
      ) : (
        <ErrorBanner
          error={bindings.error}
          onRetry={() => {
            void bindings.refetch();
          }}
        />
      ),
    );
  const canManage = !isForbidden(secrets.error);
  // Edit needs the form, which waits for the secrets list.
  const canEdit = canManage && names.length > 0 && secrets.data !== undefined;

  let form: JSX.Element;
  if (!canManage)
    form = <p className="m-0 text-sm">Only people who can manage secrets can change these.</p>;
  else if (names.length === 0)
    form = <p className="m-0">This workflow references no secrets, so there is nothing to bind.</p>;
  else if (secrets.isPending) form = <Loading />;
  else if (secrets.data === undefined)
    form = (
      <ErrorBanner
        error={secrets.error}
        onRetry={() => {
          void secrets.refetch();
        }}
      />
    );
  else
    form = (
      <form
        onSubmit={submit}
        aria-describedby={hintId}
        className="grid gap-2 rounded-control border border-border bg-surface p-3"
      >
        <p id={hintId} className="m-0 text-sm">
          Saving replaces the tenant’s whole map. Pick the secret its runs send for each name; a
          name left unbound sends the workspace secret, unless another tenant binds it, and then the
          tenant’s runs are refused. Leave every name unbound to remove the tenant.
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
            aria-invalid={invalid !== null && !TENANT.test(tenant.trim())}
            aria-describedby={invalid === null ? undefined : tenantError}
            onChange={(event) => {
              const value = event.currentTarget.value;
              // Typing a listed tenant starts from its map, so a save never drops a binding
              // nobody looked at.
              const existing = find(value.trim());
              if (existing !== undefined && existing.tenant === loadedFrom) {
                setTenant(value);
                return;
              }
              const kept = loadedFrom === null ? drafts : { ...drafts, [loadedFrom]: map };
              setDrafts(kept);
              if (existing !== undefined) {
                load(value, kept[existing.tenant] ?? existing.bindings, existing.tenant);
              } else if (loadedFrom !== null) load(value, {}, null);
              else setTenant(value);
            }}
          />
        </label>
        {names.map((name) => {
          const value = map[name] ?? '';
          const stale = value !== '' && !active.has(value);
          return (
            <label key={name} className="grid max-w-72 gap-1 label-caps">
              {`Sends for ${name}`}
              <select
                className={FIELD}
                value={value}
                onChange={(event) => {
                  const next = event.currentTarget.value;
                  setMap((m) => ({ ...m, [name]: next }));
                }}
              >
                <option value="">
                  {boundByOthers(name, tenant.trim())
                    ? 'Not bound (runs are refused)'
                    : `Workspace secret ${name}`}
                </option>
                {stale && <option value={value}>{`${value} (no active version)`}</option>}
                {choices.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </label>
          );
        })}
        {invalid !== null && (
          <p id={tenantError} role="alert">
            {invalid}
          </p>
        )}
        {save.isError && <ErrorBanner error={save.error} />}
        <Button
          ref={saveButton}
          type="submit"
          className="justify-self-start"
          disabled={save.isPending}
        >
          Save tenant secrets
        </Button>
      </form>
    );

  return section(
    <>
      {listed.length === 0 ? (
        <p className="m-0">No tenant has its own secrets on this workflow.</p>
      ) : (
        <div className="table-scroll" role="region" aria-label="Tenant bindings" tabIndex={0}>
          <table>
            <thead>
              <tr>
                <th scope="col">Tenant</th>
                <th scope="col">Sends</th>
                <th scope="col">Updated</th>
                {canEdit && (
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {listed.map((t) => (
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
                  {canEdit && (
                    <td>
                      <Button
                        variant="secondary"
                        onClick={() => {
                          edit(t);
                        }}
                      >
                        Edit<span className="sr-only"> {t.tenant}</span>
                      </Button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {form}
      <p aria-live="polite" className="m-0 text-sm">
        {saved}
      </p>
      <ConfirmDialog
        copy={
          removing === null
            ? null
            : {
                title: `Remove ${removing}’s secrets?`,
                description: (
                  <span className="wrap-anywhere">
                    Runs started by {removing}’s keys will send the workspace secrets, or be refused
                    where another tenant binds a name.
                  </span>
                ),
                confirm: 'Remove',
                destructive: true,
              }
        }
        onCancel={() => {
          setRemoving(null);
          saveButton.current?.focus();
        }}
        onConfirm={() => {
          if (removing === null) return;
          send(removing, {});
          setRemoving(null);
        }}
      />
    </>,
  );
}
