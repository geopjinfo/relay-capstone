import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type JSX } from 'react';
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- Use the shared numeric setting registry in the console.
import {
  RUNTIME_SETTINGS,
  type BootSetting,
  type RuntimeSettingKey,
  type SettingWrite,
  type WorkspaceSetting,
} from '@relay/contract/settings';
import { useApi } from '../api/api-context.js';
import { ApiError } from '../api/api-fetch.js';
import { listRuntimeSettings, updateRuntimeSetting } from '../api/runtime-settings.js';
import { Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';
import { queryKeys } from '../hooks/query-keys.js';
import { ROLLBACK_KEY, SettingHistoryPanel } from './setting-history-panel.js';

const LABELS: Record<RuntimeSettingKey, string> = {
  hook_ip: 'Hooks per client address',
  hook_workflow: 'Hooks per workflow',
  api_key: 'Requests per API key',
  session_idle_minutes: 'Session idle timeout (minutes)',
  session_absolute_hours: 'Maximum session lifetime (hours)',
  require_totp_for_admins: 'Require TOTP for admins and owners',
};

const SOURCES: Record<WorkspaceSetting['source'], string> = {
  env: 'Environment variable',
  workspace: 'Workspace',
  org: 'Organization',
  default: 'Default',
};

const BOOT_NAMES: Record<BootSetting['key'], string> = {
  profile: 'RELAY_PROFILE',
  rate_window_seconds: 'RELAY_RATE_WINDOW_SECONDS',
};

const PANEL = 'rounded-control border border-border bg-surface p-3';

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
  save,
}: {
  setting: WorkspaceSetting;
  busy: boolean;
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
      </div>
    </form>
  );
}

export function RuntimeSettingsPage({ section }: { section: 'limits' | 'security' }): JSX.Element {
  const { client } = useApi();
  const cache = useQueryClient();
  const rollingBack = useIsMutating({ mutationKey: ROLLBACK_KEY }) > 0;
  const queryKey = queryKeys.runtimeSettings();
  const settings = useQuery({
    queryKey,
    queryFn: ({ signal }) => listRuntimeSettings(client, signal),
    staleTime: Infinity,
    refetchOnMount: 'always',
  });
  const save = useMutation({
    mutationFn: async ({ key, write }: { key: RuntimeSettingKey; write: SettingWrite }) => {
      try {
        return await updateRuntimeSetting(client, key, write);
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 409) throw error;
        await settings.refetch();
        return 'conflict' as const;
      }
    },
    onSuccess: async (updated) => {
      if (updated === 'conflict') return;
      await cache.cancelQueries({ queryKey });
      void cache.invalidateQueries({ queryKey: queryKeys.audit() });
      await cache.invalidateQueries({ queryKey });
    },
  });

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
  const sectionSettings = settings.data.filter(
    (setting): setting is WorkspaceSetting =>
      setting.scope === 'workspace' && RUNTIME_SETTINGS[setting.key].section === section,
  );

  return (
    <div className="grid gap-3">
      {save.isError && <ErrorBanner error={save.error} />}
      {save.data === 'conflict' && (
        <p role="status">
          A setting changed before you could save. The latest settings were loaded. Review the
          current value before saving again.
        </p>
      )}
      {save.isSuccess && save.data !== 'conflict' && <p role="status">Setting saved.</p>}
      {sectionSettings.map((setting) => {
        const title = `setting-${setting.key}`;
        // Name whoever set the value in effect, so an inherited value isn't credited to the workspace.
        const fromOrg = setting.source === 'org';
        const changedBy = fromOrg ? setting.org_changed_by : setting.changed_by;
        const changedAt = fromOrg ? setting.org_changed_at : setting.changed_at;
        return (
          <article key={setting.key} aria-labelledby={title} className={PANEL}>
            <h2 id={title} className="mt-0">
              {LABELS[setting.key]}
            </h2>
            <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
              <dt>Current value</dt>
              <dd className="m-0 font-mono">
                {setting.key === 'require_totp_for_admins'
                  ? setting.value === 1
                    ? 'On'
                    : 'Off'
                  : setting.value}
              </dd>
              <dt>Source</dt>
              <dd className="m-0">{SOURCES[setting.source]}</dd>
              <dt>Changed by</dt>
              <dd className="m-0 wrap-anywhere">{changedBy ?? '—'}</dd>
              <dt>Changed at</dt>
              <dd className="m-0">
                {changedAt === null ? '—' : <time dateTime={changedAt}>{changedAt}</time>}
              </dd>
            </dl>
            {setting.source === 'env' ? (
              <p className="mb-0">
                Change <code className="wrap-anywhere">{RUNTIME_SETTINGS[setting.key].env}</code> in
                the API environment.
              </p>
            ) : setting.readonly ? (
              <p className="mb-0">
                {setting.source === 'org' && !setting.workspace_override
                  ? 'Set by the organization. Workspaces cannot override it.'
                  : 'Read-only'}
              </p>
            ) : (
              <SettingEditor
                key={`${String(setting.version)}-${String(setting.value)}`}
                setting={setting}
                busy={busy}
                save={(write) => {
                  save.mutate({ key: setting.key, write });
                }}
              />
            )}
            <HistoryToggle setting={setting} all={sectionSettings} section={section} busy={busy} />
          </article>
        );
      })}
      {section === 'limits' && (
        <section aria-labelledby="boot-limits-title" className={PANEL}>
          <h2 id="boot-limits-title" className="mt-0">
            Boot settings
          </h2>
          <p>Read-only. Changes require an API restart.</p>
          <dl className="m-0 grid gap-2">
            {settings.data
              .filter((setting) => setting.scope === 'boot')
              .map((setting) => (
                <div key={setting.key}>
                  <dt>
                    <code className="wrap-anywhere">{BOOT_NAMES[setting.key]}</code>
                  </dt>
                  <dd className="m-0">{setting.value}</dd>
                  <dd className="m-0 text-fg-muted">{SOURCES[setting.source]}</dd>
                </div>
              ))}
          </dl>
        </section>
      )}
    </div>
  );
}
