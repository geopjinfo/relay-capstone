// @vitest-environment jsdom
import '../support/dom.js';
import type { CreatedApiKey, Schedule, Webhook, WebhookWithSecret } from '@relay/contract';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { apiError, json } from '../support/fake-api.js';
import { renderConsole, renderSignedIn } from '../support/render.js';

const SECTIONS = [
  {
    page: 'api-keys',
    heading: 'API keys',
    group: 'Access',
    flag: 'RELAY_API_KEYS',
    path: '/api-keys',
    body: { api_keys: [] },
    content: 'No API keys yet.',
  },
  {
    page: 'secrets',
    heading: 'Secrets',
    group: 'Automation',
    flag: 'RELAY_SECRETS',
    path: '/secrets',
    body: { secrets: [] },
    content: 'No secrets yet.',
  },
  {
    page: 'outbound-webhooks',
    heading: 'Outbound webhooks',
    group: 'Automation',
    flag: 'RELAY_WEBHOOKS',
    path: '/webhooks',
    body: { webhooks: [] },
    content: 'No outbound webhooks yet.',
  },
  {
    page: 'schedules',
    heading: 'Schedules',
    group: 'Automation',
    flag: 'RELAY_SCHEDULES',
    path: '/catalog/workflows?limit=50',
    body: { workflows: [], next_cursor: null },
    content: 'No published schedules yet.',
  },
] as const;

function boot({
  disabled,
  optIn = true,
  profile = 'production',
}: {
  disabled?: (typeof SECTIONS)[number]['flag'];
  optIn?: boolean;
  profile?: 'production' | 'graded';
} = {}): Response {
  return json(200, {
    profile,
    flags: [
      { name: 'RELAY_ADMIN_INTEGRATIONS', value: optIn },
      ...SECTIONS.map(({ flag }) => ({ name: flag, value: flag !== disabled })),
    ].map((flag) => ({ ...flag, source: 'env', graded: 'forced_off', description: flag.name })),
  });
}

it.each(SECTIONS)(
  'REQ-437: $heading uses the existing API from its Admin group and replaces its legacy URL',
  async ({ page, heading, group, path, body, content }) => {
    const length = window.history.length;
    const { calls } = renderSignedIn({
      hash: `#/settings/${page}`,
      routes: {
        'GET /ops/flags': () => boot(),
        [`GET ${path}`]: () => json(200, body),
      },
    });

    expect(await screen.findByText(content)).toBeInTheDocument();
    expect(window.location.hash).toBe(`#/settings/admin/${page}`);
    expect(window.history.length).toBe(length + 1);
    const nav = within(screen.getByRole('navigation', { name: 'Admin' }));
    const links = nav.getByRole('heading', { name: group }).parentElement;
    expect(links).toContainElement(nav.getByRole('link', { name: heading }));
    expect(nav.getByRole('link', { name: heading })).toHaveAttribute('aria-current', 'page');
    expect(nav.getByRole('link', { name: 'Inbound webhooks' })).toBeInTheDocument();
    expect(calls).toContainEqual(expect.objectContaining({ method: 'GET', path }));
  },
);

it.each(SECTIONS)(
  'REQ-437: $heading explains its disabled backing flag before requesting data',
  async ({ page, flag, path }) => {
    const { calls } = renderSignedIn({
      hash: `#/settings/admin/${page}`,
      routes: { 'GET /ops/flags': () => boot({ disabled: flag }) },
    });

    expect(await screen.findByText(flag)).toBeInTheDocument();
    expect(calls.some((call) => call.path === path)).toBe(false);
  },
);

it.each(SECTIONS.filter(({ page }) => page !== 'schedules'))(
  'REQ-437: a production viewer cannot open $heading even when the integration is enabled',
  async ({ page, heading, path }) => {
    const { calls } = renderSignedIn({
      hash: `#/settings/admin/${page}`,
      routes: {
        'GET /ops/flags': () => boot(),
        'GET /audit-events?limit=1': () => apiError(403, 'forbidden', 'Viewer role'),
      },
    });

    expect(await screen.findByText(/only admins and owners can manage/i)).toBeInTheDocument();
    expect(
      within(screen.getByRole('navigation', { name: 'Admin' })).queryByRole('link', {
        name: heading,
      }),
    ).not.toBeInTheDocument();
    expect(calls.some((call) => call.path === path)).toBe(false);
  },
);

const SCHEDULE = {
  workflow_id: 'nightly',
  cron: '0 0 * * *',
  timezone: 'UTC',
  paused: false,
  overlap: 'skip',
  catch_up: 'once',
  next_fire_at: null,
  last_fired_at: null,
} satisfies Schedule;

const SCHEDULE_ROUTES = {
  'GET /catalog/workflows?limit=50': () =>
    json(200, {
      workflows: [
        {
          id: 'nightly',
          name: 'Nightly',
          version: 1,
          trigger: { type: 'schedule', path: null },
          description: null,
          usage: null,
          needs_approval: false,
          side_effects: [],
          ai_steps: 0,
        },
      ],
      next_cursor: null,
    }),
  'GET /workflows/nightly/schedule': () => json(200, SCHEDULE),
};

it('REQ-437: a production viewer can read a permitted schedule without write controls', async () => {
  const { calls } = renderSignedIn({
    hash: '#/settings/admin/schedules',
    routes: {
      ...SCHEDULE_ROUTES,
      'GET /ops/flags': () => boot(),
      'GET /audit-events?limit=1': () => apiError(403, 'forbidden', 'Viewer role'),
    },
  });

  expect(await screen.findByText('0 0 * * *')).toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: /^(pause|resume) schedule$/i }),
  ).not.toBeInTheDocument();
  expect(calls.some(({ method }) => method === 'POST')).toBe(false);
});

it('REQ-437: schedule writes recheck deployment availability before sending a mutation', async () => {
  const user = userEvent.setup();
  let enabled = true;
  const { calls } = renderSignedIn({
    hash: '#/settings/admin/schedules',
    routes: {
      ...SCHEDULE_ROUTES,
      'GET /ops/flags': () => (enabled ? boot() : boot({ disabled: 'RELAY_SCHEDULES' })),
    },
  });

  await user.click(await screen.findByRole('button', { name: 'Pause schedule' }));
  enabled = false;
  await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Pause' }));
  expect(await screen.findByText('RELAY_SCHEDULES')).toBeInTheDocument();
  expect(calls.some(({ path }) => path.endsWith('/pause'))).toBe(false);
});

it('REQ-437: an Admin can pause and resume an enabled schedule using the existing routes', async () => {
  const user = userEvent.setup();
  let schedule: Schedule = SCHEDULE;
  const { calls } = renderSignedIn({
    hash: '#/settings/admin/schedules',
    routes: {
      ...SCHEDULE_ROUTES,
      'GET /ops/flags': () => boot(),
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

  await user.click(await screen.findByRole('button', { name: 'Pause schedule' }));
  await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Pause' }));
  await user.click(await screen.findByRole('button', { name: 'Resume schedule' }));
  expect(await screen.findByText('Active', { exact: true })).toBeInTheDocument();
  expect(calls.filter(({ method }) => method === 'POST').map(({ path }) => path)).toEqual([
    '/workflows/nightly/schedule/pause',
    '/workflows/nightly/schedule/resume',
  ]);
});

it('REQ-437: opting out preserves endpoint-based availability', async () => {
  const { calls } = renderSignedIn({
    hash: '#/settings/admin/api-keys',
    routes: {
      'GET /ops/flags': () => boot({ optIn: false, disabled: 'RELAY_API_KEYS' }),
      'GET /api-keys': () => apiError(404, 'not_found', 'Disabled'),
    },
  });

  expect(
    await screen.findByText('API keys are unavailable in this environment.'),
  ).toBeInTheDocument();
  expect(calls.some(({ path }) => path === '/api-keys')).toBe(true);
});

it('REQ-437: graded keeps its read-only Admin behavior', async () => {
  const { calls } = renderSignedIn({
    hash: '#/settings/admin/api-keys',
    routes: {
      'GET /ops/flags': () => boot({ optIn: false, profile: 'graded', disabled: 'RELAY_API_KEYS' }),
    },
  });

  expect(await screen.findByText('Admin is read-only in the graded profile.')).toBeInTheDocument();
  expect(screen.queryByText('RELAY_API_KEYS')).not.toBeInTheDocument();
  expect(calls.some(({ path }) => path === '/api-keys')).toBe(false);
});

it('REQ-437: graded ignores the integrations flag and keeps endpoint-based Schedules', async () => {
  const { calls } = renderSignedIn({
    hash: '#/settings/admin/schedules',
    routes: {
      ...SCHEDULE_ROUTES,
      'GET /ops/flags': () => boot({ profile: 'graded', disabled: 'RELAY_SCHEDULES' }),
    },
  });

  expect(await screen.findByText('0 0 * * *')).toBeInTheDocument();
  expect(screen.queryByText('RELAY_SCHEDULES')).not.toBeInTheDocument();
  expect(calls).toContainEqual(
    expect.objectContaining({ method: 'GET', path: '/catalog/workflows?limit=50' }),
  );
});

it('REQ-437: Schedules loads nothing when the Admin access check fails', async () => {
  const { calls } = renderSignedIn({
    hash: '#/settings/admin/schedules',
    routes: {
      ...SCHEDULE_ROUTES,
      'GET /ops/flags': () => boot({ disabled: 'RELAY_SCHEDULES' }),
      'GET /audit-events?limit=1': () => apiError(500, 'internal', 'Boom'),
    },
  });

  expect(await screen.findByText('Could not verify Admin settings.')).toBeInTheDocument();
  expect(calls.some(({ path }) => path.startsWith('/catalog/'))).toBe(false);
  expect(calls.some(({ path }) => path.includes('/schedule'))).toBe(false);
});

it('REQ-437: a demo-token tab makes no Admin integration calls', async () => {
  const { calls } = renderConsole({ hash: '#/settings/admin/schedules' });

  expect(await screen.findByText('Settings need a signed-in session.')).toBeInTheDocument();
  expect(calls.some(({ path }) => path === '/ops/flags' || path.startsWith('/catalog/'))).toBe(
    false,
  );
});

it('REQ-437: the Secrets section sends a write-only value to the existing version route', async () => {
  const user = userEvent.setup();
  const value = 'write-only-fixture';
  const { calls, queryClient } = renderSignedIn({
    hash: '#/settings/admin/secrets',
    routes: {
      'GET /ops/flags': () => boot(),
      'GET /secrets': () => json(200, { secrets: [] }),
      'PUT /secrets/DEPLOY': () =>
        json(201, {
          name: 'DEPLOY',
          version: 1,
          status: 'active',
          created_at: '2026-12-05T10:00:00Z',
          revoked_at: null,
        }),
    },
  });

  await user.type(await screen.findByLabelText('Secret name'), 'DEPLOY');
  const field = screen.getByLabelText('Secret value');
  expect(field).toHaveAttribute('type', 'password');
  await user.type(field, value);
  await user.click(screen.getByRole('button', { name: 'Save secret version' }));
  await waitFor(() => {
    expect(field).toHaveValue('');
    expect(queryClient.isMutating()).toBe(0);
  });
  expect(calls).toContainEqual(
    expect.objectContaining({
      method: 'PUT',
      path: '/secrets/DEPLOY',
      body: JSON.stringify({ value }),
    }),
  );
  expect(
    JSON.stringify(
      queryClient
        .getMutationCache()
        .getAll()
        .map(({ state }) => state),
    ),
  ).not.toContain(value);
  expect(document.body).not.toHaveTextContent(value);
});

const WEBHOOK = {
  id: 'whk_1',
  kind: 'standard',
  url: 'https://example.test/events',
  description: '',
  event_types: ['run.failed'],
  workflow_id: null,
  enabled: true,
  disabled_reason: null,
  failing_since: null,
  secret_version: 1,
  created_at: '2026-12-05T10:00:00Z',
  updated_at: '2026-12-05T10:00:00Z',
} satisfies Webhook;

it('REQ-437: outbound webhook deliveries and signing-secret rotation use the existing routes', async () => {
  const user = userEvent.setup();
  const { calls } = renderSignedIn({
    hash: '#/settings/admin/outbound-webhooks',
    routes: {
      'GET /ops/flags': () => boot(),
      'GET /webhooks': () => json(200, { webhooks: [WEBHOOK] }),
      'GET /webhooks/whk_1/deliveries?limit=100': () => json(200, { deliveries: [] }),
      'POST /webhooks/whk_1/rotate-secret': () =>
        json(200, { ...WEBHOOK, secret_version: 2, secret: 'whsec_rotated_fixture' }),
    },
  });

  await user.click(await screen.findByRole('button', { name: 'View deliveries' }));
  expect(await screen.findByText('No matching deliveries.')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Rotate signing secret' }));
  await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Rotate' }));
  await user.click(await screen.findByRole('button', { name: 'Copy signing secret' }));
  expect(await navigator.clipboard.readText()).toBe('whsec_rotated_fixture');
  expect(screen.queryByRole('button', { name: 'Copy signing secret' })).not.toBeInTheDocument();
  expect(calls).toContainEqual(
    expect.objectContaining({ method: 'GET', path: '/webhooks/whk_1/deliveries?limit=100' }),
  );
});

it.each([
  {
    page: 'api-keys',
    heading: 'API keys',
    path: '/api-keys',
    list: { api_keys: [] },
    field: 'Key name',
    input: 'Deploy',
    option: 'runs:read',
    submit: 'Create API key',
    copy: 'Copy API key',
    credential: {
      id: 'key_1',
      name: 'Deploy',
      prefix: 'rly_test_example',
      scopes: ['runs:read'],
      created_at: '2026-12-05T10:00:00Z',
      expires_at: null,
      revoked_at: null,
      last_used_at: null,
      key: 'rly_test_late_fixture',
    } satisfies CreatedApiKey,
    value: 'rly_test_late_fixture',
  },
  {
    page: 'outbound-webhooks',
    heading: 'Outbound webhooks',
    path: '/webhooks',
    list: { webhooks: [] },
    field: 'Endpoint URL',
    input: 'https://example.test/events',
    option: 'run.failed',
    submit: 'Create webhook',
    copy: 'Copy signing secret',
    credential: {
      ...WEBHOOK,
      secret: 'whsec_late_fixture',
    } satisfies WebhookWithSecret,
    value: 'whsec_late_fixture',
  },
])(
  'REQ-437: $page guards pending issuance when navigating to another Admin section',
  async ({ page, heading, path, list, field, input, option, submit, copy, credential, value }) => {
    const user = userEvent.setup();
    let respond: (response: Response) => void = () => undefined;
    const response = new Promise<Response>((resolve) => {
      respond = resolve;
    });
    const { calls, queryClient } = renderSignedIn({
      hash: `#/settings/admin/${page}`,
      routes: {
        'GET /ops/flags': () => boot(),
        [`GET ${path}`]: () => json(200, list),
        [`POST ${path}`]: () => response,
        'GET /secrets': () => json(200, { secrets: [] }),
      },
    });

    await user.type(await screen.findByLabelText(field), input);
    await user.click(screen.getByLabelText(option));
    await user.click(screen.getByRole('button', { name: submit }));
    await waitFor(() => {
      expect(calls).toContainEqual(expect.objectContaining({ method: 'POST', path }));
    });

    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      const secrets = screen.getByRole('link', { name: 'Secrets' });
      await user.click(secrets);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(window.location.hash).toBe(`#/settings/admin/${page}`);
      expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);

      confirm.mockReturnValue(true);
      await user.click(secrets);
      await screen.findByLabelText('Secret name');
      respond(json(201, credential));
      await waitFor(() => {
        expect(queryClient.isMutating()).toBe(0);
      });
      await user.click(screen.getByRole('link', { name: heading }));
      await screen.findByLabelText(field);
      expect(screen.queryByRole('button', { name: copy })).not.toBeInTheDocument();
      expect(document.body).not.toHaveTextContent(value);
    } finally {
      respond(json(201, credential));
      confirm.mockRestore();
    }
  },
);
