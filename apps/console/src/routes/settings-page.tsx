import { useState, type JSX } from 'react';
import type { WorkspaceRole } from '@relay/contract';
import {
  APPEARANCE,
  readPreference,
  savePreference,
  SETTINGS_PAGES,
  type Preference,
  type SettingsPageId,
} from '../app/settings.js';
import { ApiKeysPage } from './api-keys-page.js';
import { InboundWebhooksPage } from './inbound-webhooks-page.js';
import { OutboundWebhooksPage } from './outbound-webhooks-page.js';
import { SchedulesPage } from './schedules-page.js';
import { SecretsPage } from './secrets-page.js';

const ROLES: Record<WorkspaceRole, string> = {
  owner: 'Has the same workspace permissions as an admin.',
  admin: 'Also manages API keys, secrets and outbound webhooks, and reads audit history.',
  editor: 'Also creates, edits and publishes workflows, and starts and cancels runs.',
  approver: 'Also approves or rejects runs waiting for a decision.',
  viewer: 'Reads workflows, runs and approvals.',
};

function Members(): JSX.Element {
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
      <a href="#/settings/audit?area=members">Member audit log</a>
    </>
  );
}

function PreferenceField(props: { name: Preference; label: string }): JSX.Element {
  const { name, label } = props;
  const [value, setValue] = useState(
    () => document.documentElement.dataset[name] ?? readPreference(name),
  );
  return (
    <label className="grid max-w-60 gap-1 label-caps">
      {label}
      <select
        className="min-h-8 rounded-control border border-border-strong bg-surface px-2 font-sans text-sm tracking-normal text-fg normal-case"
        value={value}
        onChange={(event) => {
          const next = event.currentTarget.value;
          savePreference(name, next);
          setValue(next);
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
}

export function SettingsPage({ page }: { page: SettingsPageId }): JSX.Element {
  return (
    <section aria-labelledby="settings-title" className="grid min-w-0 max-w-3xl gap-3">
      <h1 id="settings-title" className="m-0">
        {SETTINGS_PAGES[page]}
      </h1>
      {page === 'members' && <Members />}
      {page === 'api-keys' && <ApiKeysPage />}
      {page === 'secrets' && <SecretsPage />}
      {page === 'inbound-webhooks' && <InboundWebhooksPage />}
      {page === 'outbound-webhooks' && <OutboundWebhooksPage />}
      {page === 'schedules' && <SchedulesPage />}
      {page === 'appearance' && (
        <>
          <PreferenceField name="theme" label="Theme" />
          <PreferenceField name="motion" label="Motion" />
          <PreferenceField name="view" label="View" />
        </>
      )}
    </section>
  );
}
