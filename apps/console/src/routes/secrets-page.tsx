import type { SecretVersion } from '@relay/contract';
import { useRef, useState, type JSX, type SubmitEvent } from 'react';
import { Button } from '../components/button.js';
import { ConfirmDialog } from '../components/confirm-dialog.js';
import { EmptyState } from '../components/empty-state.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Panel } from '../components/panel.js';
import { Time } from '../components/time.js';
import { useSecrets, useSecretVersions } from '../hooks/use-secrets.js';
import {
  isForbidden,
  SETTINGS_INPUT,
  SETTINGS_LABEL,
  SettingsReadState,
} from './settings-controls.js';

const SECRET_VALUE_MAX = 16_384;

async function readSecretFile(file: File): Promise<string> {
  const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) resolve(reader.result);
      else reject(new Error('Could not read the secret file.'));
    };
    reader.onerror = () => {
      reject(new Error('Could not read the secret file.'));
    };
    reader.readAsArrayBuffer(file);
  });
  // Preserve a leading BOM and reject invalid UTF-8 instead of changing the submitted value.
  return new TextDecoder('utf-8', { ignoreBOM: true, fatal: true }).decode(bytes);
}

export function SecretsPage(): JSX.Element {
  const { secrets, save: saveVersion, refresh } = useSecrets();
  const [expanded, setExpanded] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveMessage, setSaveMessage] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);

  async function save(event: SubmitEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (saving) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const name = fields.get('name');
    const typed = fields.get('value');
    const input = fileInput.current;
    const file = input?.files?.item(0);
    if (typeof name !== 'string' || typeof typed !== 'string') return;
    // The value belongs only to this request. Don't put it in React state or mutation variables.
    form.reset();
    if (input !== null) input.value = '';
    setSaving(true);
    setSaveMessage('');
    try {
      let value = typed;
      if (file !== null && file !== undefined) {
        // UTF-8 needs at most four bytes per character. Bound the read before decoding.
        value = file.size <= SECRET_VALUE_MAX * 4 ? await readSecretFile(file).catch(() => '') : '';
      }
      if (value.length === 0 || value.length > SECRET_VALUE_MAX) {
        setSaveMessage(
          `Enter a secret value or choose a UTF-8 file with 1 to ${String(SECRET_VALUE_MAX)} characters.`,
        );
        return;
      }
      await saveVersion(name, value);
      setSaveMessage('Secret version saved.');
    } catch {
      // A response may echo details about a rejected write.
      setSaveMessage('Could not save the secret version. Check your access and try again.');
    } finally {
      setSaving(false);
    }
  }

  // A refetch can be forbidden while React Query still holds an earlier successful read.
  if (isForbidden(secrets.error) || secrets.data === undefined) {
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
      <Panel titleId="create-secret-title" title="Create a secret">
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            void save(event);
          }}
        >
          <div className="flex flex-wrap items-end gap-3">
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
            <label className={SETTINGS_LABEL}>
              Secret value
              <input
                className={SETTINGS_INPUT}
                name="value"
                type="password"
                maxLength={SECRET_VALUE_MAX}
                autoComplete="new-password"
                onPaste={(event) => {
                  if (!/[\r\n]/.test(event.clipboardData.getData('text/plain'))) return;
                  // Password inputs strip line breaks before the form can validate the value.
                  event.preventDefault();
                  event.currentTarget.value = '';
                  setSaveMessage('Choose a UTF-8 file for a multiline secret.');
                }}
              />
            </label>
            <label className={SETTINGS_LABEL}>
              Secret file
              <input
                className={SETTINGS_INPUT}
                type="file"
                ref={fileInput}
                aria-describedby="secret-file-help"
              />
            </label>
          </div>
          <p id="secret-name-help" className="m-0 text-sm text-fg-muted">
            Start with a letter. Use letters, digits or underscores. An existing name gets a new
            version.
          </p>
          <p id="secret-file-help" className="m-0 text-sm text-fg-muted">
            For multiline values, choose a UTF-8 file. Its contents replace the typed value.
          </p>
          <p role="status" className="m-0 empty:hidden">
            {saveMessage}
          </p>
          <Button type="submit" className="justify-self-start" disabled={saving}>
            Save secret version
          </Button>
        </form>
      </Panel>
      {secrets.isError && <SettingsReadState query={secrets} />}
      <Panel
        titleId="secrets-title"
        title={
          <>
            <span aria-hidden="true">Secrets</span>
            <span className="sr-only">Secrets list</span>
          </>
        }
        flush
      >
        {secrets.data.length === 0 ? (
          <EmptyState compact title="No secrets yet." />
        ) : (
          <div className="table-scroll" role="region" aria-label="Secrets table" tabIndex={0}>
            <table className="w-full border-collapse text-left">
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Value</th>
                  <th scope="col">Version</th>
                  <th scope="col">Updated</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {secrets.data.map((secret) => (
                  <tr key={secret.name} className="border-t border-border">
                    <th scope="row" className="py-2.5 pr-3 font-mono font-medium">
                      {secret.name}
                    </th>
                    <td className="py-2.5 pr-3 font-mono text-sm text-fg-muted">
                      <span aria-hidden="true">•••• </span>write-only
                    </td>
                    <td className="py-2.5 pr-3">
                      {secret.current_version === null
                        ? 'No active version'
                        : `Current version ${String(secret.current_version)}`}
                      <span className="block text-sm text-fg-muted">{secret.versions} total</span>
                    </td>
                    <td className="py-2.5 pr-3">
                      <Time value={secret.updated_at} />
                    </td>
                    <td className="py-2.5 pr-3">
                      <Button
                        variant="ghost"
                        className="wrap-anywhere"
                        aria-expanded={expanded === secret.name}
                        onClick={() => {
                          setExpanded(expanded === secret.name ? null : secret.name);
                        }}
                      >
                        Versions for {secret.name}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
      <p className="m-0 flex items-start gap-2 rounded-control border border-border bg-subtle p-3 text-sm text-fg-muted">
        <span>
          Values can be replaced but never read back, here or through the API. Runs resolve them at
          the step that needs them.
        </span>
      </p>
      {expanded !== null && <SecretVersions key={expanded} name={expanded} onChanged={refresh} />}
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
  const [confirm, setConfirm] = useState<SecretVersion | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const { detail, revoke } = useSecretVersions(name, async () => {
    if (document.activeElement === trigger.current || document.activeElement === document.body)
      heading.current?.focus();
    await onChanged();
  });

  if (isForbidden(detail.error) || detail.data === undefined)
    return (
      <SettingsReadState
        query={detail}
        forbidden="Only admins and owners can read secret versions."
      />
    );
  return (
    <Panel
      titleId={`secret-versions-${name}`}
      titleRef={heading}
      title={
        <>
          Version history <span className="font-mono font-normal text-fg-muted">{name}</span>
        </>
      }
    >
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
                    A revoked version can't be restored.
                  </span>
                ),
                confirm: 'Revoke',
                destructive: true,
                typeToConfirm: name,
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
    </Panel>
  );
}
