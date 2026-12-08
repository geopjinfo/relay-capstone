import { useId, useState, type JSX, type SubmitEvent } from 'react';
import {
  RUNTIME_SETTINGS,
  type SettingWrite,
  type WorkspaceSetting,
} from '@relay/contract/settings';
import { ApiError } from '../api/api-fetch.js';
import { Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { Time } from '../components/time.js';
import { useOrganization, useOrgSettings } from '../hooks/use-organization.js';
import { SETTING_LABELS, SETTING_SOURCES } from './runtime-settings-page.js';
import { SETTINGS_CARD, SETTINGS_INPUT, SETTINGS_LABEL } from './settings-controls.js';

/** The api's words for a refusal it explains (403 not an org admin, 400 out of range). */
function refusal(error: unknown): string {
  return error instanceof ApiError && error.code !== null
    ? error.message
    : 'Check your connection and try again.';
}

function shown(setting: WorkspaceSetting, value: number): string {
  if (setting.key === 'require_totp_for_admins') return value === 1 ? 'On' : 'Off';
  return value.toLocaleString('en-US');
}

function Rename(props: {
  name: string;
  rename: ReturnType<typeof useOrganization>['rename'];
}): JSX.Element {
  const id = useId();
  const [name, setName] = useState(props.name);
  const [status, setStatus] = useState('');
  const { rename } = props;
  const trimmed = name.trim();

  function submit(event: SubmitEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (rename.isPending) return;
    if (trimmed === '' || trimmed.length > 120) {
      setStatus('Enter a name of 1 to 120 characters.');
      document.getElementById(id)?.focus();
      return;
    }
    setStatus('');
    rename.mutate(trimmed, {
      onSuccess: (updated) => {
        setName(updated.name);
        setStatus(`Renamed to ${updated.name}.`);
      },
      onError: (error) => {
        setStatus(`Could not rename the organization. ${refusal(error)}`);
      },
    });
  }

  return (
    <form className="grid gap-2" noValidate onSubmit={submit}>
      <label htmlFor={id} className={SETTINGS_LABEL}>
        New name
      </label>
      <div className="flex flex-wrap gap-2">
        <input
          id={id}
          className={`${SETTINGS_INPUT} min-h-8 max-w-72`}
          value={name}
          maxLength={120}
          autoComplete="organization"
          onChange={(event) => {
            setName(event.currentTarget.value);
          }}
        />
        <Button
          type="submit"
          variant="secondary"
          disabled={rename.isPending || trimmed === props.name}
        >
          Rename
        </Button>
      </div>
      <p role="status" className="m-0 empty:hidden">
        {status}
      </p>
    </form>
  );
}

function OrgDefault(props: {
  setting: WorkspaceSetting;
  busy: boolean;
  save: (write: SettingWrite) => void;
}): JSX.Element {
  const { setting, busy, save } = props;
  const id = useId();
  const totp = setting.key === 'require_totp_for_admins';
  // Never start from the value in effect: it may be this workspace's own or an env var's.
  const start = (): string =>
    setting.org_value === null ? (totp ? '0' : '') : String(setting.org_value);
  const [value, setValue] = useState(start);
  // A save or a reread moves the version: show the new value without remounting the card,
  // so focus stays on the control that was used.
  const [seen, setSeen] = useState(setting.org_version);
  if (seen !== setting.org_version) {
    setSeen(setting.org_version);
    setValue(start());
  }
  const { bounds, schema, env } = RUNTIME_SETTINGS[setting.key];
  const parsed = value.trim() === '' ? null : schema.safeParse(Number(value));
  const valid = parsed?.success === true;
  return (
    <li>
      <article aria-labelledby={`${id}-title`} className={SETTINGS_CARD}>
        <h3 id={`${id}-title`} className="m-0 text-base">
          {SETTING_LABELS[setting.key]}
        </h3>
        <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
          <dt className="text-fg-muted">Organization value</dt>
          <dd className="m-0">
            {setting.org_value === null ? 'Not set' : shown(setting, setting.org_value)}
          </dd>
          <dt className="text-fg-muted">Workspaces can override</dt>
          <dd className="m-0">{setting.workspace_override ? 'Yes' : 'No, it binds them'}</dd>
          <dt className="text-fg-muted">In effect here</dt>
          <dd className="m-0">
            {shown(setting, setting.value)}
            {setting.source === 'env'
              ? ` (from ${env}, which wins over both levels)`
              : ` (${SETTING_SOURCES[setting.source].toLowerCase()})`}
          </dd>
          <dt className="text-fg-muted">Changed</dt>
          <dd className="m-0">
            {setting.org_changed_at === null ? (
              'Never'
            ) : (
              <>
                <Time value={setting.org_changed_at} />
                {setting.org_changed_by === null ? '' : ` by ${setting.org_changed_by}`}
              </>
            )}
          </dd>
        </dl>
        <form
          className="grid justify-items-start gap-1"
          onSubmit={(event) => {
            event.preventDefault();
            if (parsed?.success === true && !busy)
              save({ version: setting.org_version, value: parsed.data });
          }}
        >
          <label htmlFor={`${id}-value`}>Organization value</label>
          <p id={`${id}-range`} className="m-0 text-sm text-fg-muted">
            {totp
              ? 'On asks every admin and owner in the organization to enrol in Relay TOTP.'
              : `Whole number from ${bounds.min.toLocaleString('en-US')} to ${bounds.max.toLocaleString('en-US')}`}
          </p>
          <div className="flex flex-wrap gap-2">
            {totp ? (
              <select
                id={`${id}-value`}
                aria-describedby={`${id}-title ${id}-range`}
                className={`${SETTINGS_INPUT} min-h-8`}
                value={value}
                onChange={(event) => {
                  setValue(event.currentTarget.value);
                }}
              >
                <option value="0">Off</option>
                <option value="1">On</option>
              </select>
            ) : (
              <input
                id={`${id}-value`}
                aria-describedby={`${id}-title ${id}-range`}
                className={`${SETTINGS_INPUT} min-h-8 w-36`}
                type="number"
                required
                min={bounds.min}
                max={bounds.max}
                step={1}
                value={value}
                onChange={(event) => {
                  setValue(event.currentTarget.value);
                }}
              />
            )}
            {/* aria-disabled, not disabled, while saving: a disabled button drops the focus. */}
            <Button
              type="submit"
              variant="secondary"
              aria-describedby={`${id}-title`}
              aria-disabled={busy}
              disabled={!valid}
            >
              Save for the organization
            </Button>
            {setting.org_value !== null && (
              <Button
                variant="secondary"
                aria-describedby={`${id}-title`}
                aria-disabled={busy}
                onClick={() => {
                  if (busy) return;
                  // Clear goes away once the value is gone, so focus waits in the field instead.
                  document.getElementById(`${id}-value`)?.focus();
                  save({ version: setting.org_version, value: null });
                }}
              >
                Clear
              </Button>
            )}
          </div>
        </form>
      </article>
    </li>
  );
}

function OrgDefaults(): JSX.Element {
  const { settings, save } = useOrgSettings();
  const [saved, setSaved] = useState('');
  if (settings.data === undefined)
    return settings.isError ? (
      <ErrorBanner error={settings.error} onRetry={() => void settings.refetch()} />
    ) : (
      <Loading />
    );
  const inherited = settings.data.filter(
    (setting): setting is WorkspaceSetting =>
      setting.scope === 'workspace' && setting.levels.includes('org'),
  );
  const busy = settings.isFetching || save.isPending;
  return (
    <>
      <p role="status" className="m-0 empty:hidden">
        {save.isError
          ? `Could not save. ${refusal(save.error)}`
          : save.data === 'conflict'
            ? 'Someone changed this setting first. The latest values were loaded; review them before saving again.'
            : saved}
      </p>
      <ul className="m-0 grid gap-2 p-0" role="list">
        {inherited.map((setting) => (
          <OrgDefault
            key={setting.key}
            setting={setting}
            busy={busy}
            save={(write) => {
              setSaved('');
              save.mutate(
                { key: setting.key, write },
                {
                  onSuccess: (result) => {
                    if (result === 'conflict') return;
                    setSaved(
                      write.value === null
                        ? `Cleared the organization value for ${SETTING_LABELS[setting.key].toLowerCase()}.`
                        : `Saved ${SETTING_LABELS[setting.key].toLowerCase()} for the organization.`,
                    );
                  },
                },
              );
            }}
          />
        ))}
      </ul>
    </>
  );
}

/**
 * Admin > Organization (REQ-449 part one): the organization's name and the runtime defaults its
 * workspaces inherit. The api lets only organization owners and admins change either, so a
 * workspace admin who isn't one sees the form and gets the api's refusal.
 */
export function OrganizationPage({ writable }: { writable: boolean }): JSX.Element {
  const { organization, rename } = useOrganization();
  return (
    <>
      <p className="m-0 max-w-prose">
        Settings here apply to every workspace in the organization. Only organization owners and
        admins can change them.
      </p>
      <section aria-labelledby="org-name-title" className={SETTINGS_CARD}>
        <h2 id="org-name-title" className="m-0">
          Name
        </h2>
        {organization.data === undefined ? (
          organization.isError ? (
            <ErrorBanner error={organization.error} onRetry={() => void organization.refetch()} />
          ) : (
            <Loading />
          )
        ) : (
          <>
            <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
              <dt className="text-fg-muted">Organization</dt>
              <dd className="m-0">{organization.data.name}</dd>
              <dt className="text-fg-muted">Organization ID</dt>
              <dd className="m-0 font-mono">{organization.data.id}</dd>
            </dl>
            {writable && <Rename name={organization.data.name} rename={rename} />}
          </>
        )}
      </section>
      <section aria-labelledby="org-defaults-title" className="grid min-w-0 gap-2">
        <h2 id="org-defaults-title" className="m-0">
          Defaults every workspace inherits
        </h2>
        {writable ? (
          <OrgDefaults />
        ) : (
          <p className="m-0">Only admins and owners can see organization defaults.</p>
        )}
      </section>
    </>
  );
}
