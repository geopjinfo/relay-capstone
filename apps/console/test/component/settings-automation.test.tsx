// @vitest-environment jsdom
import '../support/dom.js';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  DiscoveredWorkflow,
  Schedule,
  SecretVersion,
  Webhook,
  WebhookDelivery,
} from '@relay/contract';
import { afterEach, expect, it, vi } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json } from '../support/fake-api.js';
import { renderSignedIn } from '../support/render.js';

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
): Promise<void> {
  trigger.focus();
  await user.keyboard('{Enter}');
  const dialog = await screen.findByRole('alertdialog');
  const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
  await waitFor(() => {
    expect(cancel).toHaveFocus();
  });
  await user.tab();
  expect(within(dialog).getByRole('button', { name: action })).toHaveFocus();
  await user.keyboard('{Escape}');
  await waitFor(() => {
    expect(trigger).toHaveFocus();
  });
  await user.keyboard('{Enter}');
  await waitFor(() => {
    expect(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' }),
    ).toHaveFocus();
  });
  await user.tab();
  await user.keyboard('{Enter}');
}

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
    await checkConfirmation(user, revoke, 'Revoke');
    expect(await screen.findByText('Revoked', { exact: true })).toBeInTheDocument();
    expect(calls.filter((call) => call.path.endsWith('/revoke'))).toHaveLength(1);
  },
);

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

it('REQ-252: a forbidden secrets API explains access and hides the form', async () => {
  renderSignedIn({
    hash: '#/settings/secrets',
    routes: { 'GET /secrets': () => apiError(403, 'forbidden', 'Viewer role') },
  });
  expect(await screen.findByText('Only admins and owners can manage secrets.')).toBeInTheDocument();
  expect(screen.queryByLabelText('Secret value')).not.toBeInTheDocument();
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
  expect(await screen.findByRole('heading', { name: 'Updated receiver' })).toBeInTheDocument();
  expect(calls.find(({ method }) => method === 'PATCH')?.body).toContain(
    '"description":"Updated receiver"',
  );
  await checkConfirmation(user, screen.getByRole('button', { name: 'Disable webhook' }), 'Disable');
  await user.click(await screen.findByRole('button', { name: 'Enable webhook' }));
  expect(await screen.findByRole('button', { name: 'Disable webhook' })).toBeInTheDocument();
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
