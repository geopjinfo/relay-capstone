import { PageHeader } from '../components/page-header.js';
import { PANEL_LIST, Panel } from '../components/panel.js';
import { SavedMark } from '../components/saved-mark.js';
import { useEffect, useState, type JSX } from 'react';
import type { WorkspaceRole } from '@relay/contract';
import {
  APPEARANCE,
  readPreference,
  savePreference,
  subscribePreferences,
  type Preference,
} from '../app/settings.js';

const ROLES: Record<WorkspaceRole, string> = {
  owner: 'Also runs first-run setup, on top of every admin permission.',
  admin: 'Also manages API keys, secrets and outbound webhooks, and reads audit history.',
  editor: 'Also creates, edits and publishes workflows, and starts and cancels runs.',
  approver: 'Also approves or rejects runs waiting for a decision.',
  viewer: 'Reads workflows, runs and approvals.',
};

export function MemberRoleGuidance(): JSX.Element {
  return (
    <>
      <p>
        Ask your Relay operator to add or remove members, change roles or grant workflow access.
      </p>
      <dl className="grid gap-2 rounded-control border border-border bg-surface p-3">
        {Object.entries(ROLES).map(([role, description]) => (
          <div key={role}>
            <dt className="font-semibold">{role}</dt>
            <dd>{description}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

function PreferenceField(props: { name: Preference; label: string; hint?: string }): JSX.Element {
  const { name, label, hint } = props;
  const hintId = `${name}-hint`;
  const [value, setValue] = useState(
    () => document.documentElement.dataset[name] ?? readPreference(name),
  );
  // Counts this field's saves, so each one draws the check again.
  const [saves, setSaves] = useState(0);
  // Another tab saved a choice: storage already holds it, and main.tsx puts it on <html>.
  useEffect(() => {
    const follow = (): void => {
      setValue(readPreference(name));
    };
    window.addEventListener('storage', follow);
    // The view shortcut (REQ-359) changes a choice without touching this select.
    const stop = subscribePreferences((changed) => {
      if (changed === name)
        setValue(document.documentElement.dataset[name] ?? readPreference(name));
    });
    return () => {
      window.removeEventListener('storage', follow);
      stop();
    };
  }, [name]);
  const select = (
    <label className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-sm font-medium">
      {label}
      <select
        className="min-h-8 min-w-40 rounded-control border border-border-strong bg-surface px-2 font-sans text-sm font-normal text-fg"
        value={value}
        aria-describedby={hint === undefined ? undefined : hintId}
        onChange={(event) => {
          const next = event.currentTarget.value;
          savePreference(name, next);
          setValue(next);
          setSaves((n) => n + 1);
        }}
      >
        {Object.entries(APPEARANCE[name]).map(([option, text]) => (
          <option key={option} value={option}>
            {text}
          </option>
        ))}
      </select>
    </label>
  );
  // The choice applies at once, so the field itself says it was kept (D-2272).
  const field = (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
      {select}
      <span className="min-h-8 min-w-14 content-center">
        <SavedMark key={saves} show={saves > 0} announce />
      </span>
    </div>
  );
  // The hint sits outside the label, so the select's name stays just the label.
  return (
    <li className="grid gap-1 px-4 py-3">
      {field}
      {hint !== undefined && (
        <p id={hintId} className="m-0 max-w-prose text-sm text-fg-muted">
          {hint}
        </p>
      )}
    </li>
  );
}

const MOTION_HINT =
  "System follows your device's reduce motion setting. Reduced keeps the console still. Full keeps motion on even when the device asks for less.";

const CONTRAST_HINT =
  "System follows your device's contrast setting. More darkens secondary text, borders and links in light, and lightens them in dark. Secondary text gets closer to body text.";

const VIEW_HINT =
  'Simple uses plain words and keeps ids, codes and raw data behind Technical details. Developer shows them in place. Until you pick one, approvers and viewers start in Simple and everyone else in Developer. Shift+D switches at any time.';

export function AppearancePage(): JSX.Element {
  return (
    <section aria-labelledby="settings-title" className="grid min-w-0 max-w-4xl gap-5">
      <PageHeader titleId="settings-title" title="Appearance" eyebrow="Settings · You" />
      <Panel titleId="appearance-panel" title="On this device" flush>
        <ul className={PANEL_LIST}>
          <PreferenceField name="theme" label="Theme" />
          <PreferenceField name="contrast" label="Contrast" hint={CONTRAST_HINT} />
          <PreferenceField name="motion" label="Motion" hint={MOTION_HINT} />
          <PreferenceField name="view" label="View" hint={VIEW_HINT} />
        </ul>
      </Panel>
    </section>
  );
}
