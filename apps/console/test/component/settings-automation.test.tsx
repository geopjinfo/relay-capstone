// @vitest-environment jsdom
import '../support/dom.js';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  DiscoveredWorkflow,
  Schedule,
  SecretVersion,
  Webhook,
  WebhookDelivery,
} from '@relay/contract';
import { afterEach, expect, it, vi } from 'vitest';
import { queryKeys } from '../../src/hooks/query-keys.js';
import { axeViolations } from '../support/axe.js';
import { apiError, json } from '../support/fake-api.js';
import { pageHeading, renderSignedIn, TEST_SESSION } from '../support/render.js';

const DATE = '2026-11-29T10:00:00Z';
const SECRET_VERSION = {
  name: 'DEPLOY',
  version: 1,
  status: 'active',
  created_at: DATE,
  revoked_at: null,
} satisfies SecretVersion;
const WEBHOOK = {
  id: 'whk_1',
  kind: 'standard',
  url: 'https://example.test/events',
  description: 'Deploy receiver',
  event_types: ['run.failed'],
  workflow_id: null,
  enabled: true,
  disabled_reason: null,
  failing_since: null,
  secret_version: 1,
  created_at: DATE,
  updated_at: DATE,
} satisfies Webhook;
const DELIVERY = {
  id: 'msg_1',
  event_type: 'run.failed',
  event_id: '1',
  state: 'dead',
  attempts: 10,
  last_status: 500,
  created_at: DATE,
  last_attempt_at: DATE,
  next_attempt_at: null,
  delivered_at: null,
  last_error: null,
} satisfies WebhookDelivery;
const SCHEDULE = {
  workflow_id: 'nightly',
  cron: '0 1 * * *',
  timezone: 'Europe/Paris',
  overlap: 'skip',
  catch_up: 'once',
  paused: false,
  next_fire_at: DATE,
  last_fired_at: null,
} satisfies Schedule;
const PUBLISHED = {
  id: 'nightly',
  name: 'Nightly deploy',
  version: 1,
  trigger: { type: 'schedule', path: null },
  description: null,
  usage: null,
  needs_approval: false,
  side_effects: [],
  ai_steps: 0,
} satisfies DiscoveredWorkflow;

afterEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.theme;
});

function theme(value: string): void {
  window.localStorage.setItem('relay.appearance.theme', value);
}

async function checkConfirmation(
  user: ReturnType<typeof userEvent.setup>,
  trigger: HTMLElement,
  action: string,
  phrase?: string,
): Promise<void> {
  trigger.focus();
  await user.keyboard('{Enter}');
  const dialog = await screen.findByRole('alertdialog');
  const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
  // A type-to-confirm (REQ-362) opens on its field; the button works once the name is typed.
  const field =
    phrase === undefined
      ? null
      : within(dialog).getByRole('textbox', { name: `Type ${phrase} to confirm` });
  await waitFor(() => {
    expect(field ?? cancel).toHaveFocus();
  });
  if (phrase !== undefined) {
    await user.keyboard(phrase);
    await user.tab();
  }
  await user.tab();
  expect(within(dialog).getByRole('button', { name: action })).toHaveFocus();
  await user.keyboard('{Escape}');
  await waitFor(() => {
    expect(trigger).toHaveFocus();
  });
  await user.keyboard('{Enter}');
  const again = within(screen.getByRole('alertdialog'));
  await waitFor(() => {
    expect(
      phrase === undefined
        ? again.getByRole('button', { name: 'Cancel' })
        : again.getByRole('textbox', { name: `Type ${phrase} to confirm` }),
    ).toHaveFocus();
  });
  if (phrase !== undefined) {
    await user.keyboard(`${phrase}{Enter}`);
    return;
  }
  await user.tab();
  await user.keyboard('{Enter}');
}

it('REQ-437: Secrets uses a preview table and write-only callout', async () => {
  renderSignedIn({
    hash: '#/settings/secrets',
    routes: {
      'GET /secrets': () =>
        json(200, {
          secrets: [{ name: 'DEPLOY', current_version: 1, versions: 2, updated_at: DATE }],
        }),
    },
  });
  const list = await screen.findByRole('region', { name: 'Secrets table' });
  expect(within(list).getByRole('columnheader', { name: 'Value' })).toBeInTheDocument();
  expect(within(list).getByText('DEPLOY')).toHaveClass('font-mono');
  expect(within(list).getByText('write-only', { selector: 'td' })).toHaveClass('font-mono');
  expect(screen.getByText(/Values can be replaced but never read back/)).toBeInTheDocument();
  const save = screen.getByRole('button', { name: 'Save secret version' });
  const createPanel = save.closest<HTMLElement>('[data-panel]');
  expect(createPanel).not.toBeNull();
  expect(
    within(createPanel ?? document.createElement('div')).getByRole('heading', {
      name: 'Create a secret',
    }),
  ).toBeInTheDocument();
});

it.each(['light', 'dark'])(
  'REQ-252: Secrets writes and revokes versions by keyboard in %s',
  async (color) => {
    theme(color);
    const user = userEvent.setup();
    const versions: SecretVersion[] = [];
    const { calls, queryClient } = renderSignedIn({
      hash: '#/settings/secrets',
      routes: {
        'GET /secrets': () =>
          json(200, {
            secrets:
              versions.length === 0
                ? []
                : [
                    {
                      name: 'DEPLOY',
                      current_version: versions[0]?.status === 'active' ? 1 : null,
                      versions: 1,
                      updated_at: DATE,
                    },
                  ],
          }),
        'GET /secrets/DEPLOY': () =>
          json(200, {
            name: 'DEPLOY',
            current_version: versions[0]?.status === 'active' ? 1 : null,
            versions,
          }),
        'PUT /secrets/DEPLOY': () => {
          versions.push(SECRET_VERSION);
          return json(201, SECRET_VERSION);
        },
        'POST /secrets/DEPLOY/versions/1/revoke': () => {
          versions[0] = { ...SECRET_VERSION, status: 'revoked', revoked_at: DATE };
          return json(200, versions[0]);
        },
      },
    });
    // The page first, then its form: two lazy reveals can outlast one findBy under load (#440).
    await pageHeading('Secrets');
    await user.type(await screen.findByLabelText('Secret name'), 'DEPLOY');
    const value = screen.getByLabelText('Secret value');
    expect(value).toHaveAttribute('type', 'password');
    await user.type(value, 'write-only-fixture');
    await user.click(screen.getByRole('button', { name: 'Save secret version' }));
    await user.click(await screen.findByRole('button', { name: 'Versions for DEPLOY' }));
    expect(value).toHaveValue('');
    expect(calls.find((call) => call.method === 'PUT')?.body).toBe(
      '{"value":"write-only-fixture"}',
    );
    expect(document.body).not.toHaveTextContent('write-only-fixture');
    expect(
      JSON.stringify(
        queryClient
          .getMutationCache()
          .getAll()
          .map((mutation) => mutation.state),
      ),
    ).not.toContain('write-only-fixture');
    const revoke = await screen.findByRole('button', { name: 'Revoke DEPLOY version 1' });
    expect(document.documentElement).toHaveAttribute('data-theme', color);
    expect(await axeViolations(document.body)).toEqual([]);
    await checkConfirmation(user, revoke, 'Revoke', 'DEPLOY');
    expect(await screen.findByText('Revoked', { exact: true })).toBeInTheDocument();
    expect(calls.filter((call) => call.path.endsWith('/revoke'))).toHaveLength(1);
  },
);

it('REQ-437: Inbound webhooks shows a preview callout and trigger table', async () => {
  renderSignedIn({
    hash: '#/settings/inbound-webhooks',
    routes: {
      'GET /catalog/workflows?limit=50': () =>
        json(200, {
          workflows: [{ ...PUBLISHED, trigger: { type: 'webhook', path: '/hooks/nightly' } }],
          next_cursor: null,
        }),
    },
  });
  expect(await screen.findByText(/Publish a workflow with a webhook trigger/)).toBeInTheDocument();
  const list = screen.getByRole('region', { name: 'Inbound table' });
  expect(within(list).getByRole('columnheader', { name: 'Workflow' })).toBeInTheDocument();
  expect(within(list).getByRole('columnheader', { name: 'Endpoint' })).toBeInTheDocument();
  expect(
    within(list).getByText(new URL('/hooks/nightly', window.location.origin).href),
  ).toHaveClass('font-mono');
});

it.each(['light', 'dark'])(
  'REQ-252: Inbound webhooks copies the serving URL by keyboard in %s',
  async (color) => {
    theme(color);
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: '#/settings/inbound-webhooks',
      routes: {
        'GET /catalog/workflows?limit=50': () =>
          json(200, { workflows: [PUBLISHED], next_cursor: 'second' }),
        'GET /catalog/workflows?limit=50&cursor=second': () =>
          json(200, {
            workflows: [{ ...PUBLISHED, trigger: { type: 'webhook', path: '/hooks/nightly' } }],
            next_cursor: null,
          }),
      },
    });
    const copy = await screen.findByRole('button', { name: 'Copy webhook URL for Nightly deploy' });
    expect(screen.getByText('X-Relay-Secret', { exact: true })).toBeInTheDocument();
    expect(document.documentElement).toHaveAttribute('data-theme', color);
    expect(await axeViolations(document.body)).toEqual([]);
    copy.focus();
    await user.keyboard('{Enter}');
    expect(await navigator.clipboard.readText()).toBe(
      new URL('/hooks/nightly', window.location.origin).href,
    );
    expect(calls.some((call) => call.path.startsWith('/hooks/'))).toBe(false);
  },
);

it('REQ-437: Outbound webhooks uses create and list panels', async () => {
  renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: { 'GET /webhooks': () => json(200, { webhooks: [WEBHOOK] }) },
  });
  const create = await screen.findByRole('form', { name: 'Create webhook' });
  const createPanel = create.closest<HTMLElement>('[data-panel]');
  expect(createPanel).not.toBeNull();
  expect(
    within(createPanel ?? document.createElement('div')).getByRole('heading', {
      name: 'Create webhook endpoint',
    }),
  ).toBeInTheDocument();
  const list = screen.getByRole('region', { name: 'Outbound table' });
  expect(within(list).getByRole('columnheader', { name: 'Endpoint' })).toBeInTheDocument();
  expect(within(list).getByRole('columnheader', { name: 'Status' })).toBeInTheDocument();
  expect(within(list).getByText(WEBHOOK.url)).toHaveClass('font-mono');
  expect(within(list).getByText('Enabled')).toBeInTheDocument();
});

it.each(['light', 'dark'])(
  'REQ-252: Outbound webhooks copies a rotated secret once and redelivers in %s',
  async (color) => {
    theme(color);
    const user = userEvent.setup();
    let webhooks: Webhook[] = [WEBHOOK];
    let delivery: WebhookDelivery = DELIVERY;
    const { calls, queryClient } = renderSignedIn({
      hash: '#/settings/outbound-webhooks',
      routes: {
        'GET /webhooks': () => json(200, { webhooks }),
        'POST /webhooks/whk_1/rotate-secret': () =>
          json(200, { ...WEBHOOK, secret_version: 2, secret: 'whsec_rotation_fixture' }),
        'GET /webhooks/whk_1/deliveries?limit=100': () => json(200, { deliveries: [delivery] }),
        'POST /webhooks/whk_1/deliveries/msg_1/redeliver': () => {
          delivery = { ...delivery, state: 'pending', attempts: 0 };
          return json(200, delivery);
        },
        'DELETE /webhooks/whk_1': () => {
          webhooks = [];
          return new Response(null, { status: 204 });
        },
      },
    });
    const rotate = await screen.findByRole('button', { name: 'Rotate signing secret' });
    expect(document.documentElement).toHaveAttribute('data-theme', color);
    expect(await axeViolations(document.body)).toEqual([]);
    await checkConfirmation(user, rotate, 'Rotate');
    const notice = await screen.findByRole('heading', { name: 'Signing secret rotated' });
    expect(notice).toHaveFocus();
    expect(document.body).not.toHaveTextContent('whsec_rotation_fixture');
    expect(
      JSON.stringify(
        queryClient
          .getMutationCache()
          .getAll()
          .map((mutation) => mutation.state),
      ),
    ).not.toContain('whsec_rotation_fixture');
    await user.tab();
    expect(screen.getByRole('button', { name: 'Copy signing secret' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(await navigator.clipboard.readText()).toBe('whsec_rotation_fixture');
    expect(screen.queryByRole('button', { name: 'Copy signing secret' })).not.toBeInTheDocument();
    await user.keyboard('{Enter}');
    expect(notice).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'View deliveries' }));
    const redeliver = await screen.findByRole('button', { name: 'Redeliver msg_1' });
    await checkConfirmation(user, redeliver, 'Redeliver');
    expect(await screen.findByText('pending', { exact: true })).toBeInTheDocument();
    await checkConfirmation(user, screen.getByRole('button', { name: 'Delete webhook' }), 'Delete');
    expect(await screen.findByText('No outbound webhooks yet.')).toBeInTheDocument();
    expect(calls.filter((call) => call.method === 'POST' || call.method === 'DELETE')).toHaveLength(
      3,
    );
  },
);

it('REQ-252: a schedule sits in a panel named by its workflow, with its state in the bar', async () => {
  renderSignedIn({
    hash: '#/settings/schedules',
    routes: {
      'GET /catalog/workflows?limit=50': () =>
        json(200, { workflows: [PUBLISHED], next_cursor: null }),
      'GET /workflows/nightly/schedule': () => json(200, SCHEDULE),
    },
  });
  const link = await screen.findByRole('link', { name: PUBLISHED.name });
  const panel = link.closest<HTMLElement>('[data-panel]');
  expect(panel).toHaveAccessibleName(PUBLISHED.name);
  expect(within(panel ?? document.createElement('div')).getByRole('status')).toHaveTextContent(
    'Active',
  );
});

it.each(['light', 'dark'])(
  'REQ-252: Schedules reads, pauses and resumes by keyboard in %s',
  async (color) => {
    theme(color);
    const user = userEvent.setup();
    let schedule: Schedule = SCHEDULE;
    const { calls } = renderSignedIn({
      hash: '#/settings/schedules',
      routes: {
        'GET /catalog/workflows?limit=50': () =>
          json(200, { workflows: [PUBLISHED], next_cursor: null }),
        'GET /workflows/nightly/schedule': () => json(200, schedule),
        'POST /workflows/nightly/schedule/pause': () => {
          schedule = { ...schedule, paused: true };
          return json(200, schedule);
        },
        'POST /workflows/nightly/schedule/resume': () => {
          schedule = SCHEDULE;
          return json(200, schedule);
        },
      },
    });
    const pause = await screen.findByRole('button', { name: 'Pause schedule' });
    expect(screen.getByText('Europe/Paris')).toBeInTheDocument();
    expect(document.documentElement).toHaveAttribute('data-theme', color);
    expect(await axeViolations(document.body)).toEqual([]);
    await checkConfirmation(user, pause, 'Pause');
    expect(await screen.findByText('Paused', { exact: true })).toBeInTheDocument();
    const resume = screen.getByRole('button', { name: 'Resume schedule' });
    await waitFor(() => {
      expect(resume).toHaveFocus();
    });
    await user.keyboard('{Enter}');
    expect(await screen.findByText('Active', { exact: true })).toBeInTheDocument();
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(2);
  },
);

it.each(['pause', 'resume'] as const)(
  'REQ-432: Admin checks the current role before sending a schedule %s',
  async (action) => {
    const user = userEvent.setup();
    let admin = true;
    const { calls } = renderSignedIn({
      hash: '#/settings/admin/schedules',
      routes: {
        'GET /catalog/workflows?limit=50': () =>
          json(200, { workflows: [PUBLISHED], next_cursor: null }),
        'GET /workflows/nightly/schedule': () =>
          json(200, { ...SCHEDULE, paused: action === 'resume' }),
        'GET /audit-events?limit=1': () =>
          admin
            ? json(200, { events: [], next_cursor: null })
            : apiError(403, 'forbidden', 'Editor role'),
        [`POST /workflows/nightly/schedule/${action}`]: () => json(200, SCHEDULE),
      },
    });
    const button = await screen.findByRole('button', {
      name: new RegExp(`${action} schedule`, 'i'),
    });
    if (action === 'pause') {
      await user.click(button);
      const dialog = await screen.findByRole('alertdialog');
      admin = false;
      await user.click(within(dialog).getByRole('button', { name: 'Pause' }));
    } else {
      admin = false;
      await user.click(button);
    }
    expect(
      await screen.findByText('Only admins and owners can change schedules.'),
    ).toBeInTheDocument();
    expect(button).not.toBeInTheDocument();
    expect(screen.getByText(SCHEDULE.cron)).toBeInTheDocument();
    expect(calls.filter(({ path }) => path === '/audit-events?limit=1')).toHaveLength(2);
    expect(calls.some(({ method }) => method === 'POST')).toBe(false);
  },
);

it('REQ-432: a schedule change waits for Admin verification to recover', async () => {
  const user = userEvent.setup();
  let available = true;
  const { calls } = renderSignedIn({
    hash: '#/settings/admin/schedules',
    routes: {
      'GET /catalog/workflows?limit=50': () =>
        json(200, { workflows: [PUBLISHED], next_cursor: null }),
      'GET /workflows/nightly/schedule': () => json(200, { ...SCHEDULE, paused: true }),
      'GET /audit-events?limit=1': () =>
        available
          ? json(200, { events: [], next_cursor: null })
          : apiError(503, 'database_unavailable', 'Unavailable', { 'retry-after': '0' }),
    },
  });
  const resume = await screen.findByRole('button', { name: 'Resume schedule' });
  available = false;
  await user.click(resume);
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('Could not verify Admin settings.');
  expect(resume).not.toBeInTheDocument();
  expect(screen.getByText(SCHEDULE.cron)).toBeInTheDocument();
  available = true;
  await user.click(within(alert).getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('button', { name: 'Resume schedule' })).toBeInTheDocument();
  expect(calls.some(({ method }) => method === 'POST')).toBe(false);
});

it('REQ-252: a forbidden secrets API explains access and hides the form', async () => {
  renderSignedIn({
    hash: '#/settings/secrets',
    routes: { 'GET /secrets': () => apiError(403, 'forbidden', 'Viewer role') },
  });
  expect(await screen.findByText('Only admins and owners can manage secrets.')).toBeInTheDocument();
  expect(screen.queryByLabelText('Secret value')).not.toBeInTheDocument();
});

it('REQ-598: offers ai.spend_anomaly as an event only when the anomaly sweep is on', async () => {
  const off = renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: { 'GET /webhooks': () => json(200, { webhooks: [] }) },
  });
  expect(await screen.findByLabelText('run.failed')).toBeInTheDocument();
  expect(screen.queryByLabelText('ai.spend_anomaly')).not.toBeInTheDocument();
  off.unmount();
  renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => json(200, { webhooks: [] }),
      'GET /ops/flags': () =>
        json(200, {
          profile: 'production',
          flags: [
            {
              name: 'RELAY_SPEND_ANOMALIES',
              value: true,
              source: 'env',
              graded: 'forced_off',
              description: 'AI spend anomaly flags',
            },
          ],
        }),
    },
  });
  expect(await screen.findByLabelText('ai.spend_anomaly')).toBeInTheDocument();
});

it('REQ-376: offers ai.health_drift and ai.enum_drift as events only when the drift sweep is on', async () => {
  const off = renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: { 'GET /webhooks': () => json(200, { webhooks: [] }) },
  });
  expect(await screen.findByLabelText('run.failed')).toBeInTheDocument();
  expect(screen.queryByLabelText('ai.health_drift')).not.toBeInTheDocument();
  expect(screen.queryByLabelText('ai.enum_drift')).not.toBeInTheDocument();
  off.unmount();
  renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => json(200, { webhooks: [] }),
      'GET /ops/flags': () =>
        json(200, {
          profile: 'production',
          flags: [
            {
              name: 'RELAY_AI_DRIFT',
              value: true,
              source: 'env',
              graded: 'forced_off',
              description: 'AI step drift alerts',
            },
          ],
        }),
    },
  });
  expect(await screen.findByLabelText('ai.health_drift')).toBeInTheDocument();
  expect(screen.getByLabelText('ai.enum_drift')).toBeInTheDocument();
  expect(screen.queryByLabelText('ai.spend_anomaly')).not.toBeInTheDocument();
});

it('REQ-252: Outbound webhooks validates creation and edits, disables and enables an endpoint', async () => {
  const user = userEvent.setup();
  let webhook: Webhook | null = null;
  const { calls } = renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => json(200, { webhooks: webhook === null ? [] : [webhook] }),
      'POST /webhooks': () => {
        webhook = WEBHOOK;
        return json(201, { ...webhook, secret: 'whsec_creation_fixture' });
      },
      'PATCH /webhooks/whk_1': ({ body }) => {
        switch (body ?? '') {
          case '{"enabled":false}':
            webhook = {
              ...WEBHOOK,
              description: 'Updated receiver',
              enabled: false,
              disabled_reason: 'manual',
            };
            break;
          case '{"enabled":true}':
            webhook = { ...WEBHOOK, description: 'Updated receiver' };
            break;
          default:
            webhook = { ...WEBHOOK, description: 'Updated receiver' };
        }
        return json(200, webhook);
      },
    },
  });
  const url = await screen.findByLabelText('Endpoint URL');
  await user.type(url, WEBHOOK.url);
  await user.click(screen.getByRole('button', { name: 'Create webhook' }));
  expect(screen.getByRole('alert')).toHaveTextContent('Choose at least one event type.');
  await user.click(screen.getByLabelText('run.failed'));
  await user.click(screen.getByRole('button', { name: 'Create webhook' }));
  expect(await screen.findByRole('heading', { name: 'Webhook created' })).toHaveFocus();
  expect(document.body).not.toHaveTextContent('whsec_creation_fixture');
  expect(calls.filter(({ method }) => method === 'POST').map(({ body }) => body)).toEqual([
    '{"url":"https://example.test/events","description":"","event_types":["run.failed"],"workflow_id":null}',
  ]);
  await user.click(screen.getByRole('button', { name: 'Done' }));
  expect(screen.queryByRole('button', { name: 'Copy signing secret' })).not.toBeInTheDocument();
  await user.click(await screen.findByRole('button', { name: 'Edit webhook' }));
  const edit = within(screen.getByRole('form', { name: 'Edit webhook' }));
  const description = edit.getByLabelText('Description (optional)');
  expect(description).toHaveValue('Deploy receiver');
  await user.clear(description);
  await user.type(description, 'Updated receiver');
  await user.click(edit.getByRole('button', { name: 'Save webhook' }));
  expect(await screen.findByText('Updated receiver')).toBeInTheDocument();
  expect(calls.find(({ method }) => method === 'PATCH')?.body).toContain(
    '"description":"Updated receiver"',
  );
  await checkConfirmation(user, screen.getByRole('button', { name: 'Disable webhook' }), 'Disable');
  await user.click(await screen.findByRole('button', { name: 'Enable webhook' }));
  expect(await screen.findByRole('button', { name: 'Disable webhook' })).toBeInTheDocument();
});

it('REQ-440: creates a Slack channel over https only and sends the kind', async () => {
  const user = userEvent.setup();
  const { calls } = renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => json(200, { webhooks: [] }),
      'POST /webhooks': () =>
        json(201, {
          ...WEBHOOK,
          kind: 'slack',
          url: 'https://hooks.slack.com/…',
          secret: 'whsec_creation_fixture',
        }),
    },
  });
  await user.selectOptions(await screen.findByLabelText('Send as'), 'Slack message');
  await user.type(screen.getByLabelText('Endpoint URL'), 'http://hooks.slack.com/services/T/B/x');
  await user.click(screen.getByLabelText('run.failed'));
  await user.click(screen.getByRole('button', { name: 'Create webhook' }));
  expect(screen.getByRole('alert')).toHaveTextContent('A Slack or Teams URL must use HTTPS.');
  expect(calls.some(({ method }) => method === 'POST')).toBe(false);
  const url = screen.getByLabelText('Endpoint URL');
  await user.clear(url);
  await user.type(url, 'https://hooks.slack.com/services/T/B/x');
  await user.click(screen.getByRole('button', { name: 'Create webhook' }));
  await waitFor(() => {
    expect(calls.filter(({ method }) => method === 'POST').map(({ body }) => body)).toEqual([
      '{"url":"https://hooks.slack.com/services/T/B/x","description":"","event_types":["run.failed"],"workflow_id":null,"kind":"slack"}',
    ]);
  });
});

it('REQ-440: creates a Teams channel with its kind', async () => {
  const user = userEvent.setup();
  const { calls } = renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => json(200, { webhooks: [] }),
      'POST /webhooks': () =>
        json(201, {
          ...WEBHOOK,
          kind: 'teams',
          url: 'https://example.webhook.office.com/…',
          secret: 'whsec_creation_fixture',
        }),
    },
  });
  await user.selectOptions(await screen.findByLabelText('Send as'), 'Teams message');
  await user.type(screen.getByLabelText('Endpoint URL'), 'https://example.webhook.office.com/wf/1');
  await user.click(screen.getByLabelText('run.waiting_approval'));
  await user.click(screen.getByRole('button', { name: 'Create webhook' }));
  await waitFor(() => {
    expect(calls.filter(({ method }) => method === 'POST').map(({ body }) => body)).toEqual([
      '{"url":"https://example.webhook.office.com/wf/1","description":"","event_types":["run.waiting_approval"],"workflow_id":null,"kind":"teams"}',
    ]);
  });
});

it('REQ-462: with the Teams bot installed, a create picks a conversation and sends its bot URL', async () => {
  const user = userEvent.setup();
  const botUrl =
    'https://smba.trafficmanager.net/emea/v3/conversations/19%3Ageneral%40thread.tacv2/activities';
  const { calls } = renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => json(200, { webhooks: [] }),
      'GET /teams/conversations': () =>
        json(200, {
          conversations: [
            {
              conversation_id: '19:general@thread.tacv2',
              conversation_type: 'channel',
              name: 'Finance / General',
              bot_url: botUrl,
              installed_at: DATE,
            },
          ],
        }),
      'POST /webhooks': () =>
        json(201, {
          ...WEBHOOK,
          kind: 'teams_bot',
          url: 'https://smba.trafficmanager.net/…',
          secret: 'whsec_creation_fixture',
        }),
    },
  });
  const sendAs = await screen.findByLabelText('Send as');
  // The kind is offered once the api has listed where the bot is.
  await within(sendAs).findByRole('option', { name: 'Teams (Relay bot)' });
  await user.selectOptions(sendAs, 'Teams (Relay bot)');
  expect(screen.queryByLabelText('Endpoint URL')).toBeNull();
  await user.click(screen.getByLabelText('run.waiting_approval'));
  await user.click(screen.getByRole('button', { name: 'Create webhook' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Choose the Teams conversation to post to.',
  );
  await user.selectOptions(
    screen.getByLabelText('Teams conversation'),
    'Finance / General (channel)',
  );
  expect(await axeViolations(screen.getByRole('form', { name: 'Create webhook' }))).toEqual([]);
  await user.click(screen.getByRole('button', { name: 'Create webhook' }));
  await waitFor(() => {
    expect(calls.filter(({ method }) => method === 'POST').map(({ body }) => body)).toEqual([
      JSON.stringify({
        url: botUrl,
        description: '',
        event_types: ['run.waiting_approval'],
        workflow_id: null,
        kind: 'teams_bot',
      }),
    ]);
  });
});

it('REQ-462: without Teams approvals, or before the bot is installed anywhere, the form says what to do', async () => {
  const user = userEvent.setup();
  const off = renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: { 'GET /webhooks': () => json(200, { webhooks: [] }) },
  });
  const kinds = await screen.findByLabelText('Send as');
  await waitFor(() => {
    expect(off.calls.some((c) => c.path === '/teams/conversations')).toBe(true);
  });
  expect(within(kinds).queryByRole('option', { name: 'Teams (Relay bot)' })).toBeNull();
  off.unmount();

  renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => json(200, { webhooks: [] }),
      'GET /teams/conversations': () => json(200, { conversations: [] }),
    },
  });
  const sendAs = await screen.findByLabelText('Send as');
  // The kind is offered once the api has listed where the bot is.
  await within(sendAs).findByRole('option', { name: 'Teams (Relay bot)' });
  await user.selectOptions(sendAs, 'Teams (Relay bot)');
  expect(screen.getByText(/The Relay bot isn’t in any Teams conversation yet/)).toBeVisible();
});

const BOT_CONVERSATION = {
  conversation_id: '19:general@thread.tacv2',
  conversation_type: 'channel',
  name: 'Finance / General',
  bot_url:
    'https://smba.trafficmanager.net/emea/v3/conversations/19%3Ageneral%40thread.tacv2/activities',
  installed_at: DATE,
} as const;

it('REQ-462: a refetch that fails keeps the Teams conversation picker mid-form', async () => {
  const user = userEvent.setup();
  let listed: () => Response = () => json(200, { conversations: [BOT_CONVERSATION] });
  const { queryClient } = renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => json(200, { webhooks: [] }),
      'GET /teams/conversations': () => listed(),
    },
  });
  const sendAs = await screen.findByLabelText('Send as');
  await within(sendAs).findByRole('option', { name: 'Teams (Relay bot)' });
  await user.selectOptions(sendAs, 'Teams (Relay bot)');
  listed = () => apiError(500, 'internal', 'Something went wrong.');
  await queryClient.invalidateQueries({ queryKey: queryKeys.teamsConversations() });
  await waitFor(() => {
    expect(queryClient.getQueryState(queryKeys.teamsConversations())?.status).toBe('error');
  });
  expect(screen.getByLabelText('Teams conversation')).toBeVisible();
  expect(within(sendAs).getByRole('option', { name: 'Teams (Relay bot)' })).toBeInTheDocument();
  expect(screen.queryByLabelText('Endpoint URL')).toBeNull();
});

it('REQ-462: a 404 on a refetch, Teams approvals since turned off, stops offering the Relay bot', async () => {
  const user = userEvent.setup();
  let listed: () => Response = () => json(200, { conversations: [BOT_CONVERSATION] });
  const { queryClient, calls } = renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => json(200, { webhooks: [] }),
      'GET /teams/conversations': () => listed(),
      'POST /webhooks': () => json(201, { ...WEBHOOK, secret: 'whsec_creation_fixture' }),
    },
  });
  const sendAs = await screen.findByLabelText('Send as');
  await within(sendAs).findByRole('option', { name: 'Teams (Relay bot)' });
  await user.selectOptions(sendAs, 'Teams (Relay bot)');
  listed = () => apiError(404, 'not_found', 'Not found.');
  await queryClient.invalidateQueries({ queryKey: queryKeys.teamsConversations() });
  await waitFor(() => {
    expect(within(sendAs).queryByRole('option', { name: 'Teams (Relay bot)' })).toBeNull();
  });
  expect(screen.queryByLabelText('Teams conversation')).toBeNull();
  // The form falls back to a plain endpoint, so a create can't send a kind it no longer offers.
  expect(sendAs).toHaveValue('standard');
  await user.type(screen.getByLabelText('Endpoint URL'), 'https://example.test/events');
  await user.click(screen.getByLabelText('run.failed'));
  await user.click(screen.getByRole('button', { name: 'Create webhook' }));
  await waitFor(() => {
    expect(calls.filter(({ method }) => method === 'POST').map(({ body }) => body)).toEqual([
      JSON.stringify({
        url: 'https://example.test/events',
        description: '',
        event_types: ['run.failed'],
        workflow_id: null,
      }),
    ]);
  });
});

it('REQ-440: a channel shows its kind, keeps its kind on edit and sends a test message', async () => {
  const user = userEvent.setup();
  const teams = {
    ...WEBHOOK,
    kind: 'teams',
    url: 'https://example.webhook.office.com/…',
  } satisfies Webhook;
  const off = {
    ...WEBHOOK,
    id: 'whk_2',
    enabled: false,
    disabled_reason: 'manual',
  } satisfies Webhook;
  const { calls } = renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => json(200, { webhooks: [teams, off] }),
      'POST /webhooks/whk_1/test': () =>
        json(202, { ...DELIVERY, event_type: 'notification.test', state: 'pending', attempts: 0 }),
    },
  });
  const channel = (await screen.findByText(/Teams channel/)).closest('tr');
  const disabled = screen
    .getAllByText(/Signed webhook/)
    .map((match) => match.closest('tr'))
    .find((row): row is HTMLTableRowElement => row !== null);
  if (channel === null || disabled === undefined) throw new Error('missing rows');
  expect(within(disabled).queryByRole('button', { name: 'Send test' })).toBeNull();
  await user.click(within(channel).getByRole('button', { name: 'Edit webhook' }));
  const edit = within(screen.getByRole('form', { name: 'Edit webhook' }));
  expect(edit.queryByLabelText('Send as')).toBeNull();
  expect(edit.getByLabelText('Endpoint URL')).toHaveAccessibleDescription(
    /The saved URL stays hidden/,
  );
  const typed = edit.getByLabelText('Endpoint URL');
  await user.clear(typed);
  await user.type(typed, 'http://example.webhook.office.com/new');
  await user.click(edit.getByRole('button', { name: 'Save webhook' }));
  expect(edit.getByRole('alert')).toHaveTextContent('A Slack or Teams URL must use HTTPS.');
  expect(calls.some(({ method }) => method === 'PATCH')).toBe(false);
  await user.click(edit.getByRole('button', { name: 'Cancel edit' }));
  const queued = 'Test message queued. Check the deliveries in a few seconds.';
  const live = document.querySelector('[aria-live="polite"]');
  await user.click(within(channel).getByRole('button', { name: 'Send test' }));
  // The note is the row right under the endpoint that sent the test.
  await waitFor(() => {
    expect(channel.nextElementSibling).toHaveTextContent(queued);
  });
  await waitFor(() => {
    expect(live?.textContent).toBe(queued);
  });
  // A second test on the same row is said again, not swallowed as unchanged text.
  await user.click(within(channel).getByRole('button', { name: 'Send test' }));
  await waitFor(() => {
    expect(live?.textContent).toBe(`${queued}\u00a0`);
  });
  expect(calls.filter(({ method }) => method === 'POST').map(({ path }) => path)).toEqual([
    '/webhooks/whk_1/test',
    '/webhooks/whk_1/test',
  ]);
});

it('REQ-440: the queued note goes once Undo disables the endpoint', async () => {
  const user = userEvent.setup();
  const off = { ...WEBHOOK, enabled: false, disabled_reason: 'manual' } satisfies Webhook;
  let webhook: Webhook = off;
  renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => json(200, { webhooks: [webhook] }),
      'PATCH /webhooks/whk_1': ({ body }) => {
        webhook = body === '{"enabled":false}' ? off : WEBHOOK;
        return json(200, webhook);
      },
      'POST /webhooks/whk_1/test': () =>
        json(202, { ...DELIVERY, event_type: 'notification.test', state: 'pending', attempts: 0 }),
    },
  });
  await user.click(await screen.findByRole('button', { name: 'Enable webhook' }));
  await user.click(await screen.findByRole('button', { name: 'Send test' }));
  expect(await screen.findByText(/^Test message queued/, { selector: 'td' })).toBeVisible();
  const notices = within(screen.getByRole('region', { name: 'Notifications' }));
  await user.click(notices.getByRole('button', { name: 'Undo' }));
  expect(await screen.findByRole('button', { name: 'Enable webhook' })).toBeInTheDocument();
  expect(screen.queryByText(/^Test message queued/, { selector: 'td' })).toBeNull();
});

it('REQ-440: a refused test send is shown and the row is read again', async () => {
  const user = userEvent.setup();
  let webhook: Webhook = WEBHOOK;
  const { calls } = renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => json(200, { webhooks: [webhook] }),
      'POST /webhooks/whk_1/test': () => {
        webhook = { ...WEBHOOK, enabled: false, disabled_reason: 'failing' };
        return apiError(400, 'invalid_request', 'webhook whk_1 is disabled');
      },
    },
  });
  await user.click(await screen.findByRole('button', { name: 'Send test' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('webhook whk_1 is disabled');
  expect(await screen.findByText(/^Disabled after repeated failures/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Send test' })).toBeNull();
  expect(screen.queryByText(/Test message queued/)).toBeNull();
  expect(calls.filter(({ method }) => method === 'POST')).toHaveLength(1);
});

it('REQ-440: editing a chat channel leaves its masked URL out of the PATCH', async () => {
  const user = userEvent.setup();
  const slack = { ...WEBHOOK, kind: 'slack', url: 'https://hooks.slack.com/…' } satisfies Webhook;
  const { calls } = renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => json(200, { webhooks: [slack] }),
      'PATCH /webhooks/whk_1': () => json(200, { ...slack, description: 'Ops channel' }),
    },
  });
  await user.click(await screen.findByRole('button', { name: 'Edit webhook' }));
  const edit = within(screen.getByRole('form', { name: 'Edit webhook' }));
  await user.clear(edit.getByLabelText('Description (optional)'));
  await user.type(edit.getByLabelText('Description (optional)'), 'Ops channel');
  await user.click(edit.getByRole('button', { name: 'Save webhook' }));
  await waitFor(() => {
    expect(calls.filter(({ method }) => method === 'PATCH').map(({ body }) => body)).toEqual([
      '{"description":"Ops channel","event_types":["run.failed"],"workflow_id":null}',
    ]);
  });
});

it('REQ-462: editing a Teams bot endpoint keeps its kind and hidden address, with its own hint', async () => {
  const user = userEvent.setup();
  const bot = {
    ...WEBHOOK,
    kind: 'teams_bot',
    url: 'https://smba.trafficmanager.net/…',
  } satisfies Webhook;
  renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: { 'GET /webhooks': () => json(200, { webhooks: [bot] }) },
  });
  await user.click(await screen.findByRole('button', { name: 'Edit webhook' }));
  const edit = within(screen.getByRole('form', { name: 'Edit webhook' }));
  expect(edit.queryByLabelText('Send as')).toBeNull();
  expect(edit.queryByLabelText('Teams conversation')).toBeNull();
  expect(edit.getByLabelText('Endpoint URL')).toHaveAccessibleDescription(
    /to post to another conversation, create a new endpoint/,
  );
});

it('REQ-467: selects lifecycle events on create and preserves the subscription on edit', async () => {
  const user = userEvent.setup();
  const url = 'http://example.test/events';
  const workflowId = 'wf_expense_approval';
  const lifecycle = [
    'run.waiting_approval',
    'run.succeeded',
    'run.failed',
    'run.cancelled',
  ] as const;
  let webhooks: Webhook[] = [];
  const { calls } = renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => json(200, { webhooks }),
      'POST /webhooks': () => {
        const webhook: Webhook = {
          ...WEBHOOK,
          url,
          event_types: [...lifecycle],
          workflow_id: workflowId,
        };
        webhooks = [webhook];
        return json(201, { ...webhook, secret: 'whsec_creation_fixture' });
      },
      'PATCH /webhooks/whk_1': () => json(200, WEBHOOK),
    },
  });

  await user.type(await screen.findByLabelText('Endpoint URL'), url);
  await user.type(screen.getByLabelText('Workflow ID (optional)'), workflowId);
  for (const type of lifecycle) await user.click(screen.getByRole('checkbox', { name: type }));
  await user.click(screen.getByRole('button', { name: 'Create webhook' }));
  await user.click(await screen.findByRole('button', { name: 'Done' }));
  expect(JSON.parse(calls.find(({ method }) => method === 'POST')?.body ?? '{}')).toMatchObject({
    url,
    event_types: lifecycle,
    workflow_id: workflowId,
  });

  await user.click(await screen.findByRole('button', { name: 'Edit webhook' }));
  const edit = within(screen.getByRole('form', { name: 'Edit webhook' }));
  for (const type of lifecycle) expect(edit.getByRole('checkbox', { name: type })).toBeChecked();
  await user.click(edit.getByRole('checkbox', { name: 'run.cancelled' }));
  await user.click(edit.getByRole('checkbox', { name: 'run.running' }));
  await user.click(edit.getByRole('button', { name: 'Save webhook' }));
  await waitFor(() => {
    expect(JSON.parse(calls.find(({ method }) => method === 'PATCH')?.body ?? '{}')).toMatchObject({
      event_types: ['run.running', 'run.waiting_approval', 'run.succeeded', 'run.failed'],
      workflow_id: workflowId,
    });
  });
});

it('REQ-252: outbound signing secrets are discarded when a document leaves during issuance', async () => {
  const user = userEvent.setup();
  let respond: (response: Response) => void = () => undefined;
  const response = new Promise<Response>((resolve) => {
    respond = resolve;
  });
  const { queryClient, calls } = renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => json(200, { webhooks: [WEBHOOK] }),
      'POST /webhooks/whk_1/rotate-secret': () => response,
    },
  });
  await checkConfirmation(
    user,
    await screen.findByRole('button', { name: 'Rotate signing secret' }),
    'Rotate',
  );
  await waitFor(() => {
    expect(calls.some(({ path }) => path.endsWith('/rotate-secret'))).toBe(true);
  });
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  try {
    await user.click(screen.getByRole('link', { name: 'Workflows' }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('heading', { name: 'Outbound webhooks' })).toBeInTheDocument();
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
      window.dispatchEvent(new Event('pageshow'));
    });
    respond(json(200, { ...WEBHOOK, secret: 'whsec_late_fixture' }));
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
    expect(screen.queryByRole('button', { name: 'Copy signing secret' })).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('whsec_late_fixture');
  } finally {
    respond(json(200, { ...WEBHOOK, secret: 'whsec_late_fixture' }));
    confirm.mockRestore();
  }
});

it('REQ-213: a forbidden refetch hides cached secret metadata and version controls', async () => {
  const user = userEvent.setup();
  let forbidden = false;
  const denied = () => apiError(403, 'forbidden', 'Viewer role');
  const { queryClient } = renderSignedIn({
    hash: '#/settings/secrets',
    routes: {
      'GET /secrets': () =>
        forbidden
          ? denied()
          : json(200, {
              secrets: [{ name: 'DEPLOY', current_version: 1, versions: 1, updated_at: DATE }],
            }),
      'GET /secrets/DEPLOY': () =>
        forbidden
          ? denied()
          : json(200, { name: 'DEPLOY', current_version: 1, versions: [SECRET_VERSION] }),
    },
  });

  await user.click(await screen.findByRole('button', { name: 'Versions for DEPLOY' }));
  expect(
    await screen.findByRole('button', { name: 'Revoke DEPLOY version 1' }),
  ).toBeInTheDocument();
  forbidden = true;
  await queryClient.invalidateQueries({ queryKey: queryKeys.secret('DEPLOY') });
  expect(
    await screen.findByText('Only admins and owners can read secret versions.'),
  ).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Revoke DEPLOY version 1' })).not.toBeInTheDocument();

  await queryClient.invalidateQueries({ queryKey: queryKeys.secrets() });
  expect(await screen.findByText('Only admins and owners can manage secrets.')).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: 'DEPLOY' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Save secret version' })).not.toBeInTheDocument();
});

it('REQ-213: a forbidden refetch hides cached webhook URLs and management controls', async () => {
  const user = userEvent.setup();
  let forbidden = false;
  const denied = () => apiError(403, 'forbidden', 'Viewer role');
  const { queryClient } = renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => (forbidden ? denied() : json(200, { webhooks: [WEBHOOK] })),
      'GET /webhooks/whk_1/deliveries?limit=100': () =>
        forbidden ? denied() : json(200, { deliveries: [DELIVERY] }),
    },
  });

  expect(await screen.findByText(WEBHOOK.url)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'View deliveries' }));
  expect(await screen.findByRole('button', { name: 'Redeliver msg_1' })).toBeInTheDocument();
  forbidden = true;
  await queryClient.invalidateQueries({ queryKey: queryKeys.webhookDeliveries(WEBHOOK.id, '') });
  expect(
    await screen.findByText('Only admins and owners can read webhook deliveries.'),
  ).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Redeliver msg_1' })).not.toBeInTheDocument();

  await queryClient.invalidateQueries({ queryKey: queryKeys.webhooks() });
  expect(
    await screen.findByText('Only admins and owners can manage outbound webhooks.'),
  ).toBeInTheDocument();
  expect(screen.queryByText(WEBHOOK.url)).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Rotate signing secret' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Create webhook' })).not.toBeInTheDocument();
});

it('REQ-223: a secret file preserves line endings and clears after submission', async () => {
  const user = userEvent.setup();
  const value = '\uFEFFfirst\r\nsecond\nthird\r\n';
  const { calls } = renderSignedIn({
    hash: '#/settings/secrets',
    routes: {
      'GET /secrets': () => json(200, { secrets: [] }),
      'PUT /secrets/DEPLOY': () => json(201, SECRET_VERSION),
    },
  });

  await user.type(await screen.findByLabelText('Secret name'), 'DEPLOY');
  const password = screen.getByLabelText('Secret value');
  await user.click(password);
  await user.paste(value);
  expect(password).toHaveValue('');
  expect(screen.getByText('Choose a UTF-8 file for a multiline secret.')).toBeInTheDocument();
  const file = screen.getByLabelText('Secret file');
  await user.upload(file, new File([value], 'secret.txt', { type: 'text/plain' }));
  await user.click(screen.getByRole('button', { name: 'Save secret version' }));
  expect(file).toHaveValue('');
  expect(await screen.findByText('Secret version saved.')).toBeInTheDocument();
  expect(calls.find(({ method }) => method === 'PUT')?.body).toBe(JSON.stringify({ value }));
  expect(document.body).not.toHaveTextContent('second');
});

it.each(['copy', 'dismiss', 'navigate', 'pagehide'] as const)(
  'REQ-252: a blocked clipboard write allows manual signing-secret copy and discards it on %s',
  async (action) => {
    const user = userEvent.setup();
    const write = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockRejectedValue(new DOMException('Clipboard access denied', 'NotAllowedError'));
    const secret = 'whsec_manual_fixture';
    try {
      renderSignedIn({
        hash: '#/settings/outbound-webhooks',
        routes: {
          'GET /webhooks': () => json(200, { webhooks: [WEBHOOK] }),
          'POST /webhooks/whk_1/rotate-secret': () => json(200, { ...WEBHOOK, secret }),
        },
      });
      await checkConfirmation(
        user,
        await screen.findByRole('button', { name: 'Rotate signing secret' }),
        'Rotate',
      );
      expect(screen.queryByRole('textbox', { name: 'Signing secret' })).not.toBeInTheDocument();
      await user.click(await screen.findByRole('button', { name: 'Copy signing secret' }));
      const field = await screen.findByRole('textbox', { name: 'Signing secret' });
      expect(field).toHaveValue(secret);
      expect(field).toHaveFocus();
      const setData = vi.fn();
      if (action === 'copy') {
        fireEvent.copy(field, { clipboardData: { setData } });
        expect(setData).toHaveBeenCalledWith('text/plain', secret);
        expect(screen.getByText('Signing secret copied.')).toBeInTheDocument();
      } else if (action === 'dismiss') {
        await user.click(screen.getByRole('button', { name: 'Done' }));
      } else if (action === 'navigate') {
        await user.click(screen.getByRole('link', { name: 'Workflows' }));
        await screen.findByRole('heading', { name: 'Workflows' });
      } else {
        act(() => {
          window.dispatchEvent(new Event('pagehide'));
          expect(field).toHaveValue('');
          window.dispatchEvent(new Event('pageshow'));
        });
      }
      expect(field).not.toBeInTheDocument();
      expect(field).toHaveValue('');
      expect(screen.queryByRole('button', { name: 'Copy signing secret' })).not.toBeInTheDocument();
    } finally {
      write.mockRestore();
    }
  },
);

it('REQ-211: a pause response that arrives after sign-out leaves the query cache empty', async () => {
  const user = userEvent.setup();
  let respond: (response: Response) => void = () => undefined;
  const response = new Promise<Response>((resolve) => {
    respond = resolve;
  });
  const { queryClient } = renderSignedIn({
    hash: '#/settings/schedules',
    routes: {
      'GET /catalog/workflows?limit=50': () =>
        json(200, { workflows: [PUBLISHED], next_cursor: null }),
      'GET /workflows/nightly/schedule': () => json(200, SCHEDULE),
      'POST /workflows/nightly/schedule/pause': () => response,
      'POST /auth/logout': () => new Response(null, { status: 204 }),
    },
  });
  await checkConfirmation(
    user,
    await screen.findByRole('button', { name: 'Pause schedule' }),
    'Pause',
  );
  const mutation = queryClient.getMutationCache().getAll()[0];
  expect(mutation?.state.status).toBe('pending');
  await user.click(screen.getByRole('button', { name: 'Ops' }));
  await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
  await screen.findByRole('heading', { name: 'Sign in to Relay' });
  expect(queryClient.getQueryCache().getAll()).toEqual([]);

  respond(json(200, { ...SCHEDULE, paused: true }));
  await waitFor(() => {
    expect(mutation?.state.status).toBe('success');
  });
  expect(queryClient.getQueryCache().getAll()).toEqual([]);
});

it('REQ-233: the selected schedule refreshes its next and last fire while open', async () => {
  const user = userEvent.setup();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const next = '2026-11-30T10:00:00Z';
    let current: Schedule = SCHEDULE;
    const { calls, container, unmount } = renderSignedIn({
      hash: '#/settings/schedules',
      routes: {
        'GET /catalog/workflows?limit=50': () =>
          json(200, { workflows: [PUBLISHED], next_cursor: null }),
        'GET /workflows/nightly/schedule': () => json(200, current),
      },
    });
    try {
      expect(await screen.findByText('Never')).toBeInTheDocument();
      expect(container.querySelector('time')).toHaveAttribute('datetime', DATE);
      current = { ...SCHEDULE, next_fire_at: next, last_fired_at: DATE };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      await waitFor(() => {
        const times = container.querySelectorAll('time');
        expect(times).toHaveLength(2);
        expect(times[0]).toHaveAttribute('datetime', next);
        expect(times[1]).toHaveAttribute('datetime', DATE);
      });

      const live = screen.getByRole('button', { name: 'Live updates' });
      const reads = () => calls.filter(({ path }) => path === '/workflows/nightly/schedule');
      await user.click(live);
      const pausedAt = reads().length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(reads()).toHaveLength(pausedAt);
      await user.click(live);
      await waitFor(() => {
        expect(reads()).toHaveLength(pausedAt + 1);
      });
    } finally {
      unmount();
    }
  } finally {
    vi.useRealTimers();
  }
});

function pendingResponse(): { promise: Promise<Response>; resolve: (response: Response) => void } {
  let resolve: (response: Response) => void = () => undefined;
  const promise = new Promise<Response>((respond) => {
    resolve = respond;
  });
  return { promise, resolve };
}

async function confirmAction(
  user: ReturnType<typeof userEvent.setup>,
  trigger: HTMLElement,
  action: string,
  phrase?: string,
): Promise<void> {
  await user.click(trigger);
  const dialog = within(await screen.findByRole('alertdialog'));
  if (phrase !== undefined)
    await user.type(dialog.getByRole('textbox', { name: `Type ${phrase} to confirm` }), phrase);
  await user.click(dialog.getByRole('button', { name: action }));
}

it.each([
  ['secrets', '/secrets', 'Secrets'],
  ['outbound-webhooks', '/webhooks', 'Outbound webhooks'],
  ['inbound-webhooks', '/catalog/workflows?limit=50', 'Inbound webhook settings'],
  ['schedules', '/catalog/workflows?limit=50', 'Schedules'],
])('REQ-252: %s explains an unavailable settings API', async (page, path, label) => {
  renderSignedIn({
    hash: `#/settings/${page}`,
    routes: { [`GET ${path}`]: () => apiError(404, 'not_found', 'Route disabled') },
  });
  expect(
    await screen.findByText(`${label} are unavailable in this environment.`),
  ).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
});

it('REQ-252: inbound webhooks retries a failed catalog read and shows an empty list', async () => {
  const user = userEvent.setup();
  let reads = 0;
  renderSignedIn({
    hash: '#/settings/inbound-webhooks',
    routes: {
      'GET /catalog/workflows?limit=50': () =>
        ++reads === 1
          ? apiError(500, 'internal_error', 'Catalog unavailable')
          : json(200, { workflows: [PUBLISHED], next_cursor: 'page+/=' }),
      'GET /catalog/workflows?limit=50&cursor=page%2B%2F%3D': () =>
        json(200, {
          workflows: [{ ...PUBLISHED, trigger: { type: 'webhook', path: null } }],
          next_cursor: null,
        }),
    },
  });
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('Catalog unavailable');
  await user.click(within(alert).getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('No published inbound webhooks yet.')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /copy webhook URL/i })).not.toBeInTheDocument();
});

it('REQ-252: a catalog of webhook workflows shows no published schedules', async () => {
  renderSignedIn({
    hash: '#/settings/schedules',
    routes: {
      'GET /catalog/workflows?limit=50': () =>
        json(200, {
          workflows: [{ ...PUBLISHED, trigger: { type: 'webhook', path: '/hooks/nightly' } }],
          next_cursor: null,
        }),
    },
  });
  expect(await screen.findByText('No published schedules yet.')).toBeInTheDocument();
  expect(screen.queryByLabelText('Scheduled workflow')).not.toBeInTheDocument();
});

it('REQ-252: switching schedules shows missing details and preserves a schedule after a pause conflict', async () => {
  const user = userEvent.setup();
  const pauseResponse = pendingResponse();
  const { calls } = renderSignedIn({
    hash: '#/settings/schedules',
    routes: {
      'GET /catalog/workflows?limit=50': () =>
        json(200, {
          workflows: [PUBLISHED, { ...PUBLISHED, id: 'weekly', name: 'Weekly deploy' }],
          next_cursor: null,
        }),
      'GET /workflows/weekly/schedule': () => apiError(404, 'not_found', 'Schedule removed'),
      'GET /workflows/nightly/schedule': () =>
        json(200, { ...SCHEDULE, overlap: 'allow', catch_up: 'none' }),
      'POST /workflows/nightly/schedule/pause': () => pauseResponse.promise,
    },
  });
  const selector = await screen.findByLabelText('Scheduled workflow');
  await user.selectOptions(selector, 'weekly');
  expect(await screen.findByText(/^This schedule is unavailable/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Pause schedule' })).not.toBeInTheDocument();
  await user.selectOptions(selector, 'nightly');
  const pause = await screen.findByRole('button', { name: 'Pause schedule' });
  expect(screen.getByText('Allow overlapping runs')).toBeInTheDocument();
  expect(screen.getByText('Skip missed runs')).toBeInTheDocument();

  await confirmAction(user, pause, 'Pause');
  expect(pause).toHaveAttribute('aria-disabled', 'true');
  await user.click(pause);
  expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  expect(calls.filter(({ method }) => method === 'POST')).toHaveLength(1);
  pauseResponse.resolve(apiError(409, 'conflict', 'Schedule changed on the server'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Schedule changed on the server');
  expect(pause).toHaveAttribute('aria-disabled', 'false');
  expect(screen.getByText('Active', { exact: true })).toBeInTheDocument();
});

it('REQ-252: a rejected secret write clears its input and hides the echoed value', async () => {
  const user = userEvent.setup();
  const write = pendingResponse();
  const secret = 'rejected-fixture';
  const { calls } = renderSignedIn({
    hash: '#/settings/secrets',
    routes: {
      'GET /secrets': () => json(200, { secrets: [] }),
      'PUT /secrets/DEPLOY': () => write.promise,
    },
  });
  const save = await screen.findByRole('button', { name: 'Save secret version' });
  const form = save.closest('form');
  if (form === null) throw new Error('Expected a secret form');
  fireEvent.submit(form);
  expect(await screen.findByText(/^Enter a secret value/)).toBeInTheDocument();
  expect(calls.some(({ method }) => method === 'PUT')).toBe(false);

  await user.type(screen.getByLabelText('Secret name'), 'DEPLOY');
  const value = screen.getByLabelText('Secret value');
  await user.click(value);
  await user.paste(secret);
  expect(value).toHaveValue(secret);
  await user.click(save);
  expect(save).toBeDisabled();
  expect(value).toHaveValue('');
  fireEvent.submit(form);
  expect(calls.filter(({ method }) => method === 'PUT')).toHaveLength(1);

  write.resolve(apiError(409, 'conflict', `Rejected ${secret}`));
  expect(await screen.findByText(/^Could not save the secret version/)).toBeInTheDocument();
  expect(document.body).not.toHaveTextContent(secret);
  expect(save).toBeEnabled();
});

it('REQ-252: a failed revoke keeps the version active and prevents duplicate submissions', async () => {
  const user = userEvent.setup();
  const response = pendingResponse();
  const { calls } = renderSignedIn({
    hash: '#/settings/secrets',
    routes: {
      'GET /secrets': () =>
        json(200, {
          secrets: [{ name: 'DEPLOY', current_version: 1, versions: 1, updated_at: DATE }],
        }),
      'GET /secrets/DEPLOY': () =>
        json(200, { name: 'DEPLOY', current_version: 1, versions: [SECRET_VERSION] }),
      'POST /secrets/DEPLOY/versions/1/revoke': () => response.promise,
    },
  });
  const versions = await screen.findByRole('button', { name: 'Versions for DEPLOY' });
  await user.click(versions);
  const revoke = await screen.findByRole('button', { name: 'Revoke DEPLOY version 1' });
  await confirmAction(user, revoke, 'Revoke', 'DEPLOY');
  expect(revoke).toHaveAttribute('aria-disabled', 'true');
  await user.click(revoke);
  expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  expect(calls.filter(({ method }) => method === 'POST')).toHaveLength(1);
  response.resolve(apiError(500, 'internal_error', 'Could not revoke this version'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not revoke this version');
  expect(revoke).toHaveAttribute('aria-disabled', 'false');
  expect(screen.getByText('Active', { exact: true })).toBeInTheDocument();
  await user.click(versions);
  expect(screen.queryByRole('heading', { name: 'Version history' })).not.toBeInTheDocument();
});

it('REQ-252: outbound webhooks cancels edits, validates endpoint URLs and keeps failed edits open', async () => {
  const user = userEvent.setup();
  const { calls } = renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () =>
        json(200, {
          webhooks: [
            { ...WEBHOOK, workflow_id: 'nightly', enabled: false, disabled_reason: 'failing' },
          ],
        }),
      'PATCH /webhooks/whk_1': () => apiError(409, 'conflict', 'Webhook changed during editing'),
    },
  });
  const edit = await screen.findByRole('button', { name: 'Edit webhook' });
  expect(screen.getByText('Workflow nightly')).toBeInTheDocument();
  expect(screen.getByText(/Disabled after repeated failures/)).toBeInTheDocument();
  await user.click(edit);
  let form = within(screen.getByRole('form', { name: 'Edit webhook' }));
  expect(form.getByLabelText('Workflow ID (optional)')).toHaveValue('nightly');
  fireEvent.change(form.getByLabelText('Endpoint URL'), {
    target: { value: 'ftp://example.test' },
  });
  await user.click(form.getByRole('button', { name: 'Save webhook' }));
  expect(form.getByRole('alert')).toHaveTextContent('Enter an HTTP or HTTPS URL');
  await user.click(form.getByRole('button', { name: 'Cancel edit' }));
  expect(edit).toHaveFocus();
  expect(screen.queryByRole('form', { name: 'Edit webhook' })).not.toBeInTheDocument();
  expect(calls.some(({ method }) => method === 'PATCH')).toBe(false);
  await user.click(edit);
  form = within(screen.getByRole('form', { name: 'Edit webhook' }));
  expect(form.getByLabelText('Endpoint URL')).toHaveValue(WEBHOOK.url);
  await user.click(form.getByRole('button', { name: 'Save webhook' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Webhook changed during editing');
  expect(form.getByLabelText('Endpoint URL')).toHaveValue(WEBHOOK.url);
});

it('REQ-252: deliveries filter pending rows, show empty results and explain forbidden reads', async () => {
  const user = userEvent.setup();
  const { calls } = renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => json(200, { webhooks: [WEBHOOK] }),
      'GET /webhooks/whk_1/deliveries?limit=100': () => json(200, { deliveries: [DELIVERY] }),
      'GET /webhooks/whk_1/deliveries?limit=100&state=pending': () =>
        json(200, {
          deliveries: [{ ...DELIVERY, state: 'pending', attempts: 0, last_status: null }],
        }),
      'GET /webhooks/whk_1/deliveries?limit=100&state=succeeded': () =>
        json(200, { deliveries: [] }),
      'GET /webhooks/whk_1/deliveries?limit=100&state=dead': () =>
        apiError(403, 'forbidden', 'Access revoked'),
    },
  });
  await user.click(await screen.findByRole('button', { name: 'View deliveries' }));
  expect(await screen.findByText('Attempts 10 · HTTP 500')).toBeInTheDocument();
  const filter = screen.getByLabelText('Delivery state');
  await user.selectOptions(filter, 'pending');
  expect(await screen.findByText('Attempts 0', { exact: true })).toBeInTheDocument();
  await user.selectOptions(filter, 'succeeded');
  expect(await screen.findByText('No matching deliveries.')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Redeliver msg_1' })).not.toBeInTheDocument();
  await user.selectOptions(filter, '');
  expect(await screen.findByText('Attempts 10 · HTTP 500')).toBeInTheDocument();
  await user.selectOptions(filter, 'dead');
  expect(
    await screen.findByText('Only admins and owners can read webhook deliveries.'),
  ).toBeInTheDocument();
  expect(filter).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Hide deliveries' }));
  expect(calls.every(({ method }) => method === 'GET')).toBe(true);
});

it('REQ-252: pending signing-secret issuance blocks navigation and sign-out until confirmed', async () => {
  const user = userEvent.setup();
  const issuance = pendingResponse();
  const { calls, queryClient } = renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => json(200, { webhooks: [WEBHOOK] }),
      'POST /webhooks/whk_1/rotate-secret': () => issuance.promise,
      'GET /webhooks/whk_1/deliveries?limit=100': () => json(200, { deliveries: [DELIVERY] }),
    },
  });
  const reload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  const rotate = await screen.findByRole('button', { name: 'Rotate signing secret' });
  expect(reload()).toBe(true);
  await confirmAction(user, rotate, 'Rotate');
  expect(reload()).toBe(false);
  await user.click(screen.getByRole('button', { name: 'View deliveries' }));
  for (const name of [
    'Redeliver msg_1',
    'Disable webhook',
    'Delete webhook',
    'Rotate signing secret',
  ]) {
    const button = await screen.findByRole('button', { name });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    await user.click(button);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  }
  const create = screen.getByRole('form', { name: 'Create webhook' });
  expect(within(create).getByRole('button', { name: 'Create webhook' })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  fireEvent.submit(create);
  expect(calls.filter(({ method }) => method === 'POST').map(({ path }) => path)).toEqual([
    '/webhooks/whk_1/rotate-secret',
  ]);
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  try {
    const workflows = screen.getByRole('link', { name: 'Workflows' });
    workflows.setAttribute('target', '_blank');
    // Inspect the click after the guard and suppress jsdom's default navigation.
    window.addEventListener(
      'click',
      (event) => {
        expect(event.defaultPrevented).toBe(false);
        event.preventDefault();
      },
      { once: true },
    );
    fireEvent.click(workflows);
    expect(confirm).not.toHaveBeenCalled();

    workflows.setAttribute('target', '_self');
    await user.click(workflows);
    expect(confirm).toHaveBeenCalledOnce();
    expect(window.location.hash).toBe('#/settings/admin/outbound-webhooks');

    screen.getByRole('button', { name: 'Ops' }).focus();
    await user.keyboard('{ArrowDown}');
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(calls.some(({ path }) => path === '/auth/logout')).toBe(false);

    confirm.mockReturnValue(true);
    await user.click(workflows);
    expect(await screen.findByRole('heading', { name: 'Workflows' })).toBeInTheDocument();
    expect(confirm).toHaveBeenCalledTimes(3);
    expect(reload()).toBe(true);

    issuance.resolve(json(200, { ...WEBHOOK, secret: 'whsec_late_rotation_fixture' }));
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
    await user.click(screen.getByRole('link', { name: 'Settings' }));
    await user.click(await screen.findByRole('link', { name: 'Outbound webhooks' }));
    expect(
      await screen.findByRole('button', { name: 'Rotate signing secret' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Copy signing secret' })).not.toBeInTheDocument();
  } finally {
    confirm.mockRestore();
  }
});

it('REQ-252: a network failure during rotation clears the pending guard and allows retry', async () => {
  const user = userEvent.setup();
  let attempts = 0;
  renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => json(200, { webhooks: [WEBHOOK] }),
      'POST /webhooks/whk_1/rotate-secret': () => {
        if (++attempts === 1) throw new TypeError('Connection lost');
        return json(200, { ...WEBHOOK, secret: 'whsec_retried_rotation_fixture' });
      },
    },
  });
  const rotate = await screen.findByRole('button', { name: 'Rotate signing secret' });
  await confirmAction(user, rotate, 'Rotate');
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not issue a signing secret');
  expect(screen.queryByRole('button', { name: 'Copy signing secret' })).not.toBeInTheDocument();
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
  await confirmAction(user, rotate, 'Rotate');
  expect(await screen.findByRole('heading', { name: 'Signing secret rotated' })).toHaveFocus();
});

it.each([
  ['inbound-webhooks', 'No published inbound webhooks yet.'],
  ['schedules', 'No published schedules yet.'],
])(
  'REQ-252: %s reports a failed catalog refresh alongside its cached result',
  async (page, empty) => {
    let fail = false;
    const { queryClient } = renderSignedIn({
      hash: `#/settings/${page}`,
      routes: {
        'GET /catalog/workflows?limit=50': () =>
          fail
            ? apiError(403, 'forbidden', 'Catalog access changed')
            : json(200, { workflows: [], next_cursor: null }),
      },
    });
    expect(await screen.findByText(empty)).toBeInTheDocument();
    fail = true;
    await queryClient.invalidateQueries({ queryKey: queryKeys.publishedTriggers() });
    expect(await screen.findByRole('alert')).toHaveTextContent('Catalog access changed');
    expect(screen.getByText(empty)).toBeInTheDocument();
  },
);

it('REQ-252: secrets keeps cached metadata visible after transient list and version read failures', async () => {
  const user = userEvent.setup();
  let fail = false;
  const { queryClient } = renderSignedIn({
    hash: '#/settings/secrets',
    routes: {
      'GET /secrets': () =>
        fail
          ? apiError(500, 'internal_error', 'Secret names could not refresh')
          : json(200, {
              secrets: [{ name: 'DEPLOY', current_version: null, versions: 1, updated_at: DATE }],
            }),
      'GET /secrets/DEPLOY': () =>
        fail
          ? apiError(404, 'not_found', 'The version history was removed')
          : json(200, {
              name: 'DEPLOY',
              current_version: null,
              versions: [{ ...SECRET_VERSION, status: 'revoked', revoked_at: DATE }],
            }),
    },
  });
  expect(await screen.findByText(/^No active version/)).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Versions for DEPLOY' }));
  expect(await screen.findByText('Revoked', { exact: true })).toBeInTheDocument();
  fail = true;
  await queryClient.invalidateQueries({ queryKey: queryKeys.secrets() });
  expect(await screen.findByText('Secret names could not refresh')).toBeInTheDocument();
  expect(screen.getByText('The version history was removed')).toBeInTheDocument();
  expect(screen.getByText('Revoked', { exact: true })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Revoke DEPLOY/ })).not.toBeInTheDocument();
});

it('REQ-252: secrets rejects an oversized uploaded file without sending a write', async () => {
  const user = userEvent.setup();
  const { calls } = renderSignedIn({
    hash: '#/settings/secrets',
    routes: { 'GET /secrets': () => json(200, { secrets: [] }) },
  });
  await user.type(await screen.findByLabelText('Secret name'), 'DEPLOY');
  const file = screen.getByLabelText('Secret file');
  await user.upload(file, new File([new Uint8Array(65_537)], 'oversized.txt'));
  await user.click(screen.getByRole('button', { name: 'Save secret version' }));
  expect(await screen.findByText(/^Enter a secret value/)).toBeInTheDocument();
  expect(file).toHaveValue('');
  expect(calls.some(({ method }) => method === 'PUT')).toBe(false);
});

const toasts = () => within(screen.getByRole('region', { name: 'Notifications' }));

it.each([
  ['pausing', false, 'Pause schedule', /^Paused /, 'Active', ['pause', 'resume']],
  ['resuming', true, 'Resume schedule', /^Resumed /, 'Paused', ['resume', 'pause']],
] as const)(
  'REQ-362: %s a schedule offers Undo, which runs without a confirm',
  async (_, paused, button, title, after, posted) => {
    const user = userEvent.setup();
    let schedule: Schedule = { ...SCHEDULE, paused };
    const { calls } = renderSignedIn({
      hash: '#/settings/schedules',
      routes: {
        'GET /catalog/workflows?limit=50': () =>
          json(200, { workflows: [PUBLISHED], next_cursor: null }),
        'GET /workflows/nightly/schedule': () => json(200, schedule),
        'POST /workflows/nightly/schedule/pause': () => {
          schedule = { ...SCHEDULE, paused: true };
          return json(200, schedule);
        },
        'POST /workflows/nightly/schedule/resume': () => {
          schedule = SCHEDULE;
          return json(200, schedule);
        },
      },
    });
    const trigger = await screen.findByRole('button', { name: button });
    if (paused) await user.click(trigger);
    else await confirmAction(user, trigger, 'Pause');
    expect(await toasts().findByText(title)).toBeInTheDocument();
    await user.click(toasts().getByRole('button', { name: 'Undo' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(await screen.findByText(after, { exact: true })).toBeInTheDocument();
    expect(
      await toasts().findByText(paused ? /^Paused .* again\.$/ : /^Resumed .* again\.$/),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(toasts().queryAllByRole('button', { name: 'Undo' })).toEqual([]);
    });
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.path.split('/').pop())).toEqual(
      posted,
    );
  },
);

it.each([
  [
    'disabling',
    true,
    'Disable webhook',
    'Webhook disabled',
    'Webhook enabled again.',
    ['{"enabled":false}', '{"enabled":true}'],
  ],
  [
    'enabling',
    false,
    'Enable webhook',
    'Webhook enabled',
    'Webhook disabled again.',
    ['{"enabled":true}', '{"enabled":false}'],
  ],
] as const)(
  'REQ-362: %s a webhook offers Undo, and the Undo says how it went',
  async (_, enabled, button, title, done, patched) => {
    const user = userEvent.setup();
    const off = { ...WEBHOOK, enabled: false, disabled_reason: 'manual' } satisfies Webhook;
    let webhook: Webhook = enabled ? WEBHOOK : off;
    const { calls } = renderSignedIn({
      hash: '#/settings/outbound-webhooks',
      routes: {
        'GET /webhooks': () => json(200, { webhooks: [webhook] }),
        'PATCH /webhooks/whk_1': ({ body }) => {
          webhook = body === '{"enabled":false}' ? off : WEBHOOK;
          return json(200, webhook);
        },
      },
    });
    const trigger = await screen.findByRole('button', { name: button });
    if (enabled) await confirmAction(user, trigger, 'Disable');
    else await user.click(trigger);
    expect(await toasts().findByText(title)).toBeInTheDocument();
    expect(toasts().getByText(WEBHOOK.url)).toBeInTheDocument();
    await user.click(toasts().getByRole('button', { name: 'Undo' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(await toasts().findByText(done)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: button })).toBeInTheDocument();
    expect(toasts().queryAllByRole('button', { name: 'Undo' })).toEqual([]);
    expect(calls.filter((c) => c.method === 'PATCH').map((c) => c.body)).toEqual(patched);
  },
);

it('REQ-362: enabling a webhook the api turned off after failures offers no Undo', async () => {
  const user = userEvent.setup();
  let webhook: Webhook = { ...WEBHOOK, enabled: false, disabled_reason: 'failing' };
  renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => json(200, { webhooks: [webhook] }),
      'PATCH /webhooks/whk_1': () => {
        webhook = WEBHOOK;
        return json(200, webhook);
      },
    },
  });
  await user.click(await screen.findByRole('button', { name: 'Enable webhook' }));
  expect(await screen.findByRole('button', { name: 'Disable webhook' })).toBeInTheDocument();
  expect(toasts().queryAllByRole('button', { name: 'Undo' })).toEqual([]);
});

it('REQ-362: signing out closes an open Undo, so the next person can’t press it', async () => {
  const user = userEvent.setup();
  let webhook: Webhook = WEBHOOK;
  let signedIn = true;
  const { calls } = renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => json(200, { webhooks: [webhook] }),
      'PATCH /webhooks/whk_1': () => {
        webhook = { ...WEBHOOK, enabled: false, disabled_reason: 'manual' };
        return json(200, webhook);
      },
      'GET /auth/session': () =>
        signedIn ? json(200, TEST_SESSION) : apiError(401, 'unauthorized', 'No active session'),
      'POST /auth/logout': () => {
        signedIn = false;
        return new Response(null, { status: 204 });
      },
    },
  });
  await confirmAction(
    user,
    await screen.findByRole('button', { name: 'Disable webhook' }),
    'Disable',
  );
  await toasts().findByText('Webhook disabled');
  screen.getByRole('button', { name: 'Ops' }).focus();
  await user.keyboard('{Enter}');
  await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
  expect(await screen.findByRole('heading', { name: 'Sign in to Relay' })).toBeInTheDocument();
  await waitFor(() => {
    expect(toasts().queryByText('Webhook disabled')).toBeNull();
  });
  expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
});

it('REQ-362: deleting a webhook withdraws its open Undo', async () => {
  const user = userEvent.setup();
  let webhooks: Webhook[] = [WEBHOOK];
  renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => json(200, { webhooks }),
      'PATCH /webhooks/whk_1': () => {
        webhooks = [{ ...WEBHOOK, enabled: false, disabled_reason: 'manual' }];
        return json(200, webhooks[0]);
      },
      'DELETE /webhooks/whk_1': () => {
        webhooks = [];
        return new Response(null, { status: 204 });
      },
    },
  });
  await confirmAction(
    user,
    await screen.findByRole('button', { name: 'Disable webhook' }),
    'Disable',
  );
  await toasts().findByRole('button', { name: 'Undo' });
  await confirmAction(
    user,
    await screen.findByRole('button', { name: 'Delete webhook' }),
    'Delete',
  );
  await waitFor(() => {
    expect(toasts().queryAllByRole('button', { name: 'Undo' })).toEqual([]);
  });
});

it('REQ-362: an Undo that answers after sign-out says nothing to the next person', async () => {
  const user = userEvent.setup();
  let release: () => void = () => undefined;
  const held = new Promise<void>((r) => {
    release = r;
  });
  let schedule: Schedule = SCHEDULE;
  let signedIn = true;
  const { calls } = renderSignedIn({
    hash: '#/settings/schedules',
    routes: {
      'GET /catalog/workflows?limit=50': () =>
        json(200, { workflows: [PUBLISHED], next_cursor: null }),
      'GET /workflows/nightly/schedule': () => json(200, schedule),
      'POST /workflows/nightly/schedule/pause': () => {
        schedule = { ...SCHEDULE, paused: true };
        return json(200, schedule);
      },
      'POST /workflows/nightly/schedule/resume': async () => {
        await held;
        schedule = SCHEDULE;
        return json(200, schedule);
      },
      'GET /auth/session': () =>
        signedIn ? json(200, TEST_SESSION) : apiError(401, 'unauthorized', 'No active session'),
      'POST /auth/logout': () => {
        signedIn = false;
        return new Response(null, { status: 204 });
      },
    },
  });
  await confirmAction(user, await screen.findByRole('button', { name: 'Pause schedule' }), 'Pause');
  await user.click(await toasts().findByRole('button', { name: 'Undo' }));
  await waitFor(() => {
    expect(calls.some((c) => c.path.endsWith('/resume'))).toBe(true);
  });
  screen.getByRole('button', { name: 'Ops' }).focus();
  await user.keyboard('{Enter}');
  await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
  expect(await screen.findByRole('heading', { name: 'Sign in to Relay' })).toBeInTheDocument();
  release();
  await new Promise((r) => setTimeout(r, 100));
  expect(screen.getByRole('region', { name: 'Notifications' })).toHaveTextContent('');
});

it('REQ-463: creates an email channel from one address and sends it as mailto', async () => {
  const user = userEvent.setup();
  const { calls } = renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => json(200, { webhooks: [] }),
      'POST /webhooks': () =>
        json(201, {
          ...WEBHOOK,
          kind: 'email',
          url: 'mailto:ops@example.com',
          secret: 'whsec_creation_fixture',
        }),
    },
  });
  await user.selectOptions(await screen.findByLabelText('Send as'), 'Email');
  const address = screen.getByLabelText('Email address');
  await user.click(screen.getByLabelText('run.failed'));
  // The api's own rule: a name, a list, or characters it refuses never reach it.
  for (const typed of [
    'Ops <ops@example.com>',
    'a@example.com,b@example.com',
    'o(p)s@example.com',
    'ops@exa_mple.com',
  ]) {
    await user.clear(address);
    await user.type(address, typed);
    await user.click(screen.getByRole('button', { name: 'Create webhook' }));
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Enter one email address, with no name or second address.',
    );
  }
  expect(calls.some(({ method }) => method === 'POST')).toBe(false);
  await user.clear(address);
  await user.type(address, 'ops@example.com');
  await user.click(screen.getByRole('button', { name: 'Create webhook' }));
  await waitFor(() => {
    expect(calls.filter(({ method }) => method === 'POST').map(({ body }) => body)).toEqual([
      '{"url":"mailto:ops@example.com","description":"","event_types":["run.failed"],"workflow_id":null,"kind":"email"}',
    ]);
  });
});

it('REQ-463: an email channel shows its address and edits it without the mailto prefix', async () => {
  const user = userEvent.setup();
  const email = { ...WEBHOOK, kind: 'email', url: 'mailto:ops@example.com' } satisfies Webhook;
  const { calls } = renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => json(200, { webhooks: [email] }),
      'PATCH /webhooks/whk_1': () => json(200, { ...email, url: 'mailto:oncall@example.com' }),
    },
  });
  const row = (await screen.findByText(/Email channel/)).closest('tr');
  if (row === null) throw new Error('missing row');
  expect(within(row).getByText('mailto:ops@example.com')).toBeInTheDocument();
  await user.click(within(row).getByRole('button', { name: 'Edit webhook' }));
  const edit = within(screen.getByRole('form', { name: 'Edit webhook' }));
  const address = edit.getByLabelText('Email address');
  expect(address).toHaveValue('ops@example.com');
  expect(address).not.toHaveAccessibleDescription(/stays hidden/);
  await user.clear(address);
  await user.type(address, 'oncall@example.com');
  await user.click(edit.getByRole('button', { name: 'Save webhook' }));
  await waitFor(() => {
    expect(calls.find(({ method }) => method === 'PATCH')?.body).toContain(
      '"url":"mailto:oncall@example.com"',
    );
  });
});

it('REQ-599: offers ai.spend_digest as an event only when AI insights are on', async () => {
  const off = renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: { 'GET /webhooks': () => json(200, { webhooks: [] }) },
  });
  expect(await screen.findByLabelText('run.failed')).toBeInTheDocument();
  expect(screen.queryByLabelText('ai.spend_digest')).not.toBeInTheDocument();
  off.unmount();
  renderSignedIn({
    hash: '#/settings/outbound-webhooks',
    routes: {
      'GET /webhooks': () => json(200, { webhooks: [] }),
      'GET /ops/flags': () =>
        json(200, {
          profile: 'production',
          flags: [
            {
              name: 'RELAY_AI_INSIGHTS',
              value: true,
              source: 'env',
              graded: 'forced_off',
              description: 'AI spend insights',
            },
          ],
        }),
    },
  });
  expect(await screen.findByLabelText('ai.spend_digest')).toBeInTheDocument();
  expect(screen.queryByLabelText('ai.spend_anomaly')).not.toBeInTheDocument();
});
