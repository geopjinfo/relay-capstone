import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { SecretVersion } from '@relay/contract';
import { useRef, useState, type JSX, type SubmitEvent } from 'react';
import { useApi } from '../api/api-context.js';
import { getSecret, listSecrets, putSecret, revokeSecretVersion } from '../api/endpoints.js';
import { Button } from '../components/button.js';
import { ConfirmDialog } from '../components/confirm-dialog.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Time } from '../components/time.js';
import { queryKeys } from '../hooks/query-keys.js';
import {
  SETTINGS_CARD,
  SETTINGS_INPUT,
  SETTINGS_LABEL,
  SettingsReadState,
} from './settings-controls.js';

export function SecretsPage(): JSX.Element {
  const { client } = useApi();
  const cache = useQueryClient();
  const secrets = useQuery({
    queryKey: queryKeys.secrets(),
    queryFn: ({ signal }) => listSecrets(client, signal),
  });
  const [expanded, setExpanded] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState('');
  const refresh = async () => {
    await Promise.all([
      cache.invalidateQueries({ queryKey: queryKeys.secrets() }),
      cache.invalidateQueries({ queryKey: queryKeys.audit() }),
    ]);
  };

  async function save(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (saving) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const name = fields.get('name');
    const value = fields.get('value');
    if (typeof name !== 'string' || typeof value !== 'string' || value === '') return;
    // The value belongs only to this request. Don't put it in React state or mutation variables.
    form.reset();
    setSaving(true);
    setSaveMessage('');
    try {
      await putSecret(client, name, { value });
      await refresh();
      setSaveMessage('Secret version saved.');
    } catch {
      // A response may echo details about a rejected write.
      setSaveMessage('Could not save the secret version. Check your access and try again.');
    } finally {
      setSaving(false);
    }
  }

  if (secrets.data === undefined) {
    return (
      <SettingsReadState
        query={secrets}
        forbidden="Only admins and owners can manage secrets."
        unavailable="Secrets are unavailable in this environment."
      />
    );
  }
  return (
    <>
      <form
        className={SETTINGS_CARD}
        onSubmit={(event) => {
          void save(event);
        }}
      >
        <label className={SETTINGS_LABEL}>
          Secret name
          <input
            className={SETTINGS_INPUT}
            name="name"
            pattern="[A-Za-z][A-Za-z0-9_]{0,63}"
            maxLength={64}
            required
            autoComplete="off"
            aria-describedby="secret-name-help"
          />
        </label>
        <p id="secret-name-help" className="m-0 text-sm">
          Start with a letter. Use letters, digits or underscores. An existing name gets a new
          version.
        </p>
        <label className={SETTINGS_LABEL}>
          Secret value
          <input
            className={SETTINGS_INPUT}
            name="value"
            type="password"
            maxLength={16384}
            required
            autoComplete="new-password"
          />
        </label>
        <Button type="submit" className="justify-self-start" disabled={saving}>
          Save secret version
        </Button>
        <p role="status" className="m-0 empty:hidden">
          {saveMessage}
        </p>
      </form>
      {secrets.isError && <SettingsReadState query={secrets} />}
      {secrets.data.length === 0 && <p>No secrets yet.</p>}
      <ul className="m-0 grid gap-2 p-0" role="list">
        {secrets.data.map((secret) => (
          <li key={secret.name} className={SETTINGS_CARD}>
            <h2 className="m-0 text-base">{secret.name}</h2>
            <p className="m-0">
              {secret.current_version === null
                ? 'No active version'
                : `Current version ${String(secret.current_version)}`}
              {' · '}
              {secret.versions} total
            </p>
            <p className="m-0">
              Updated <Time value={secret.updated_at} />
            </p>
            <Button
              variant="secondary"
              className="justify-self-start wrap-anywhere"
              aria-expanded={expanded === secret.name}
              onClick={() => {
                setExpanded(expanded === secret.name ? null : secret.name);
              }}
            >
              Versions for {secret.name}
            </Button>
            {expanded === secret.name && <SecretVersions name={secret.name} onChanged={refresh} />}
          </li>
        ))}
      </ul>
    </>
  );
}

function SecretVersions({
  name,
  onChanged,
}: {
  name: string;
  onChanged: () => Promise<void>;
}): JSX.Element {
  const { client } = useApi();
  const detail = useQuery({
    queryKey: queryKeys.secret(name),
    queryFn: ({ signal }) => getSecret(client, name, signal),
  });
  const [confirm, setConfirm] = useState<SecretVersion | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const revoke = useMutation({
    mutationFn: (version: number) => revokeSecretVersion(client, name, version),
    onSuccess: async () => {
      if (document.activeElement === trigger.current || document.activeElement === document.body)
        heading.current?.focus();
      await onChanged();
    },
  });

  if (detail.data === undefined) return <SettingsReadState query={detail} />;
  return (
    <>
      <h3 ref={heading} tabIndex={-1} className="m-0 text-sm">
        Version history
      </h3>
      {detail.isError && <SettingsReadState query={detail} />}
      {revoke.isError && <ErrorBanner error={revoke.error} />}
      <ul className="m-0 grid gap-2 p-0" role="list">
        {detail.data.versions.map((version) => (
          <li key={version.version} className="grid min-w-0 gap-1 border-t border-border pt-2">
            <p className="m-0">
              Version {version.version} ·{' '}
              <span>{version.status === 'active' ? 'Active' : 'Revoked'}</span>
            </p>
            <p className="m-0">
              Created <Time value={version.created_at} />
            </p>
            {version.revoked_at !== null && (
              <p className="m-0">
                Revoked on <Time value={version.revoked_at} />
              </p>
            )}
            {version.status === 'active' && (
              <Button
                variant="secondary"
                className="justify-self-start wrap-anywhere"
                aria-disabled={revoke.isPending}
                onClick={(event) => {
                  if (revoke.isPending) return;
                  trigger.current = event.currentTarget;
                  setConfirm(version);
                }}
              >
                {`Revoke ${name} version ${String(version.version)}`}
              </Button>
            )}
          </li>
        ))}
      </ul>
      <ConfirmDialog
        copy={
          confirm === null
            ? null
            : {
                title: 'Revoke secret version?',
                description: (
                  <span className="wrap-anywhere">
                    Runs that need {name} version {confirm.version} will stop being able to use it.
                  </span>
                ),
                confirm: 'Revoke',
                destructive: true,
              }
        }
        onCancel={() => {
          setConfirm(null);
          trigger.current?.focus();
        }}
        onConfirm={() => {
          if (confirm !== null) revoke.mutate(confirm.version);
          setConfirm(null);
        }}
      />
    </>
  );
}
