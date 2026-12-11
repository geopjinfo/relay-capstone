import { SavedMark } from '../components/saved-mark.js';
import { useId, useState, type JSX } from 'react';
import {
  RUNTIME_SETTINGS,
  type BootSetting,
  type RuntimeSettingKey,
  type SettingWrite,
  type WorkspaceSetting,
} from '@relay/contract/settings';
import { Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Panel, PANEL_LIST } from '../components/panel.js';
import { Loading } from '../components/loading.js';
import { useRuntimeSettings } from '../hooks/use-runtime-settings.js';
import { SettingHistoryPanel } from './setting-history-panel.js';

export const SETTING_LABELS: Record<RuntimeSettingKey, string> = {
  hook_ip: 'Hooks per client address',
  hook_workflow: 'Hooks per workflow',
  api_key: 'Requests per API key',
  session_idle_minutes: 'Session idle timeout (minutes)',
  session_absolute_hours: 'Maximum session lifetime (hours)',
  require_totp_for_admins: 'Require TOTP for admins and owners',
  publish_requires_review: 'Require an approved review before publishing',
};

export const SETTING_SOURCES: Record<WorkspaceSetting['source'], string> = {
  env: 'Environment variable',
  workspace: 'Workspace',
  org: 'Organization',
  default: 'Default',
};

const BOOT_NAMES: Record<BootSetting['key'], string> = {
  profile: 'RELAY_PROFILE',
  rate_window_seconds: 'RELAY_RATE_WINDOW_SECONDS',
};

function HistoryToggle({
  setting,
  all,
  section,
  busy,
}: {
  setting: WorkspaceSetting;
  all: readonly WorkspaceSetting[];
  section: 'limits' | 'security';
  busy: boolean;
}): JSX.Element {
  const id = useId();
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-3">
      <Button
        variant="secondary"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => {
          setOpen((was) => !was);
        }}
      >
        {open ? 'Hide history' : 'Show history'}
      </Button>
      <div id={id}>
        {open && <SettingHistoryPanel setting={setting} all={all} section={section} busy={busy} />}
      </div>
    </div>
  );
}

function SettingEditor({
  setting,
  busy,
  saved,
  save,
}: {
  setting: WorkspaceSetting;
  busy: boolean;
  /** This setting's save just landed: the editor shows the mark beside Save (D-2272). */
  saved: boolean;
  save: (write: SettingWrite) => void;
}): JSX.Element {
  const id = useId();
  const [value, setValue] = useState(String(setting.value));
  const { bounds, schema } = RUNTIME_SETTINGS[setting.key];
  const parsed = schema.safeParse(Number(value));
  const canSave =
    parsed.success && !busy && (setting.source !== 'workspace' || parsed.data !== setting.value);

  return (
    <form
      className="mt-3 grid justify-items-start gap-1"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSave) save({ version: setting.version, value: parsed.data });
      }}
    >
      <label htmlFor={id}>New value</label>
      <p id={`${id}-range`} className="m-0 text-fg-muted">
        {setting.key === 'require_totp_for_admins' ? (
          'Admins and owners without Relay TOTP will need to enrol before they can use the workspace.'
        ) : (
          <>
            Whole number from {bounds.min.toLocaleString()} to {bounds.max.toLocaleString()}
          </>
        )}
      </p>
      <div className="flex flex-wrap gap-2">
        {setting.key === 'require_totp_for_admins' ? (
          <select
            id={id}
            aria-describedby={`${id}-range`}
            className="rounded-control border border-border-strong bg-surface px-2 py-1"
            value={value}
            disabled={busy}
            onChange={(event) => {
              setValue(event.currentTarget.value);
            }}
          >
            <option value="0">Off</option>
            <option value="1">On</option>
          </select>
        ) : (
          <input
            id={id}
            aria-describedby={`${id}-range`}
            className="w-36 rounded-control border border-border-strong bg-surface px-2 py-1"
            type="number"
            required
            min={bounds.min}
            max={bounds.max}
            step={1}
            value={value}
            disabled={busy}
            onChange={(event) => {
              setValue(event.currentTarget.value);
            }}
          />
        )}
        <Button type="submit" variant="secondary" disabled={!canSave}>
          Save
        </Button>
        {/* The page's status line announces it; the mark only shows which setting. */}
        <SavedMark show={saved} />
      </div>
    </form>
  );
}

export function RuntimeSettingsPage({ section }: { section: 'limits' | 'security' }): JSX.Element {
  const { settings, save, rollingBack } = useRuntimeSettings();

  if (settings.isError) {
    return (
      <>
        {save.data === 'conflict' && <p role="status">A setting changed before you could save.</p>}
        <ErrorBanner error={settings.error} onRetry={() => void settings.refetch()} />
      </>
    );
  }
  if (settings.data === undefined) return <Loading />;

  const busy = settings.isFetching || save.isPending || rollingBack;
  const savedKey = save.isSuccess && save.data !== 'conflict' ? save.variables.key : null;
  const sectionSettings = settings.data.filter(
    (setting): setting is WorkspaceSetting =>
      setting.scope === 'workspace' && RUNTIME_SETTINGS[setting.key].section === section,
  );

  return (
    <div className="grid gap-5">
      {save.isError && <ErrorBanner error={save.error} />}
      {save.data === 'conflict' && (
        <p role="status">
          A setting changed before you could save. The latest settings were loaded. Review the
          current value before saving again.
        </p>
      )}
      {save.isSuccess && save.data !== 'conflict' && <p role="status">Setting saved.</p>}
      <Panel
        titleId={`runtime-${section}`}
        title={section === 'limits' ? 'Limits' : 'Sign-in and security'}
        flush
      >
        <div className={PANEL_LIST}>
          {sectionSettings.map((setting) => {
            const title = `setting-${setting.key}`;
            // Name whoever set the value in effect, so an inherited value isn't credited to the workspace.
            const fromOrg = setting.source === 'org';
            const changedBy = fromOrg ? setting.org_changed_by : setting.changed_by;
            const changedAt = fromOrg ? setting.org_changed_at : setting.changed_at;
            return (
              <article key={setting.key} aria-labelledby={title} className="grid gap-2 px-4 py-3">
                <h3 id={title} className="m-0 text-sm font-semibold">
                  {SETTING_LABELS[setting.key]}
                </h3>
                <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm [&>dt]:text-fg-subtle">
                  <dt>Current value</dt>
                  <dd className="m-0 font-mono">
                    {setting.key === 'require_totp_for_admins'
                      ? setting.value === 1
                        ? 'On'
                        : 'Off'
                      : setting.value}
                  </dd>
                  <dt>Source</dt>
                  <dd className="m-0">{SETTING_SOURCES[setting.source]}</dd>
                  <dt>Changed by</dt>
                  <dd className="m-0 wrap-anywhere">{changedBy ?? '—'}</dd>
                  <dt>Changed at</dt>
                  <dd className="m-0">
                    {changedAt === null ? '—' : <time dateTime={changedAt}>{changedAt}</time>}
                  </dd>
                </dl>
                {setting.source === 'env' ? (
                  <p className="m-0 text-sm text-fg-muted">
                    Change{' '}
                    <code className="wrap-anywhere">{RUNTIME_SETTINGS[setting.key].env}</code> in
                    the API environment.
                  </p>
                ) : setting.readonly ? (
                  <p className="m-0 text-sm text-fg-muted">
                    {setting.source === 'org' && !setting.workspace_override
                      ? 'Set by the organization. Workspaces cannot override it.'
                      : 'Read-only'}
                  </p>
                ) : (
                  <SettingEditor
                    key={`${String(setting.version)}-${String(setting.value)}`}
                    setting={setting}
                    busy={busy}
                    saved={savedKey === setting.key}
                    save={(write) => {
                      save.mutate({ key: setting.key, write });
                    }}
                  />
                )}
                <HistoryToggle
                  setting={setting}
                  all={sectionSettings}
                  section={section}
                  busy={busy}
                />
              </article>
            );
          })}
        </div>
      </Panel>
      {section === 'limits' && (
        <Panel
          titleId="boot-limits-title"
          title="Boot settings"
          actions={
            <span className="text-sm text-fg-subtle">
              Read-only. Changes require an API restart.
            </span>
          }
        >
          <dl className="m-0 grid gap-2">
            {settings.data
              .filter((setting) => setting.scope === 'boot')
              .map((setting) => (
                <div key={setting.key}>
                  <dt>
                    <code className="wrap-anywhere">{BOOT_NAMES[setting.key]}</code>
                  </dt>
                  <dd className="m-0">{setting.value}</dd>
                  <dd className="m-0 text-fg-muted">{SETTING_SOURCES[setting.source]}</dd>
                </div>
              ))}
          </dl>
        </Panel>
      )}
    </div>
  );
}
