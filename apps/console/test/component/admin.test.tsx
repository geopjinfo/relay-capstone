// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { renderConsole, renderSignedIn } from '../support/render.js';

it('REQ-432: Settings opens Admin with keyboard links grouped by purpose', async () => {
  const user = userEvent.setup();
  renderSignedIn({ hash: '#/workflows' });
  const settings = await screen.findByRole('link', { name: 'Settings' });
  settings.focus();
  await user.keyboard('{Enter}');

  expect(await screen.findByRole('heading', { name: 'Admin', level: 1 })).toBeInTheDocument();
  const nav = within(screen.getByRole('navigation', { name: 'Admin' }));
  expect(nav.getAllByRole('heading').map((heading) => heading.textContent)).toEqual([
    'Workspace',
    'Access',
    'Automation',
    'Limits',
    'System',
  ]);
  expect(nav.getByRole('link', { name: 'Workspace overview' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  const members = nav.getByRole('link', { name: 'Members and roles' });
  nav.getByRole('link', { name: 'Workspace overview' }).focus();
  await user.tab();
  expect(members).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(
    await screen.findByRole('heading', { name: 'Members and roles', level: 1 }),
  ).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Members and roles' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  expect(await axeViolations(document.body)).toEqual([]);
});

it.each(['members', 'api-keys', 'secrets', 'inbound-webhooks', 'outbound-webhooks', 'schedules'])(
  'REQ-432: the legacy %s URL redirects under Admin without adding a history entry',
  async (page) => {
    const length = window.history.length;
    renderSignedIn({ hash: `#/settings/${page}` });
    await waitFor(() => {
      expect(window.location.hash).toBe(`#/settings/admin/${page}`);
    });
    expect(window.history.length).toBe(length + 1);
  },
);

it.each([
  {
    profile: 'production',
    capability: 'false',
    message: 'Only admins and owners can manage API keys.',
  },
  { profile: 'graded', capability: 'true', message: 'Admin is read-only in the graded profile.' },
  { profile: 'unknown', capability: 'true', message: 'Could not verify the deployment profile.' },
])(
  'REQ-432: $profile with admin permission $capability cannot open management controls',
  async ({ profile, capability, message }) => {
    const { calls } = renderSignedIn({
      hash: '#/settings/admin/api-keys',
      routes: {
        'GET /ops/flags': () =>
          json(200, { profile, flags: [] }, { 'x-relay-workspace-admin': capability }),
      },
    });
    expect(await screen.findByText(message)).toBeInTheDocument();
    const nav = within(screen.getByRole('navigation', { name: 'Admin' }));
    for (const name of ['API keys', 'Secrets', 'Outbound webhooks'])
      expect(nav.queryByRole('link', { name })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create API key' })).not.toBeInTheDocument();
    expect(calls.some(({ path }) => path === '/api-keys')).toBe(false);
  },
);

it('REQ-432: a read-only session can inspect a schedule without pause or resume controls', async () => {
  const { calls } = renderSignedIn({
    hash: '#/settings/admin/schedules',
    routes: {
      'GET /ops/flags': () => json(200, { profile: 'production', flags: [] }),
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
      'GET /workflows/nightly/schedule': () =>
        json(200, {
          workflow_id: 'nightly',
          cron: '0 0 * * *',
          timezone: 'UTC',
          paused: false,
          overlap: 'skip',
          catch_up: 'once',
          next_fire_at: null,
          last_fired_at: null,
        }),
    },
  });
  expect(await screen.findByText('0 0 * * *')).toBeInTheDocument();
  expect(
    screen.queryByRole('button', { name: /^(pause|resume) schedule$/i }),
  ).not.toBeInTheDocument();
  expect(calls.some(({ method }) => method === 'POST')).toBe(false);
});

it('REQ-432: System shows the boot profile and flag sources, and Limits needs no runtime API', async () => {
  const user = userEvent.setup();
  const { calls } = renderSignedIn({
    hash: '#/settings/admin/system',
    routes: {
      'GET /ops/flags': () =>
        json(
          200,
          {
            profile: 'graded',
            flags: [
              {
                name: 'OTEL_ENABLED',
                value: true,
                source: 'env',
                graded: 'settable',
                description: 'Tracing',
              },
              {
                name: 'RELAY_API_KEYS',
                value: false,
                source: 'default',
                graded: 'forced_off',
                description: 'API keys',
              },
            ],
          },
          { 'x-relay-workspace-admin': 'true' },
        ),
    },
  });
  const system = within(await screen.findByRole('region', { name: 'System' }));
  expect(await system.findByText('RELAY_PROFILE')).toBeInTheDocument();
  expect(system.getByText('graded')).toBeInTheDocument();
  expect(system.getByText('Environment variable')).toBeInTheDocument();
  expect(system.getByText('Profile default')).toBeInTheDocument();
  expect(system.getByText('On')).toBeInTheDocument();
  expect(system.getByText('Off')).toBeInTheDocument();
  expect(system.queryByRole('combobox')).not.toBeInTheDocument();
  expect(await axeViolations(document.body)).toEqual([]);
  await user.click(screen.getByRole('link', { name: 'Runtime limits' }));
  expect(
    await screen.findByText('Runtime settings are unavailable in this version.'),
  ).toBeInTheDocument();
  expect(calls.some(({ path }) => path.startsWith('/admin/settings'))).toBe(false);
});

it('REQ-432: a demo-token tab cannot use Admin and keeps its existing navigation', async () => {
  const { calls } = renderConsole({ hash: '#/settings/admin/system' });
  expect(await screen.findByText('Settings need a signed-in session.')).toBeInTheDocument();
  expect(
    within(screen.getByRole('navigation', { name: 'Main' }))
      .getAllByRole('link')
      .map((link) => link.textContent),
  ).toEqual(['Workflows', 'Runs', 'Approvals']);
  expect(screen.queryByRole('navigation', { name: 'Admin' })).not.toBeInTheDocument();
  expect(calls).toHaveLength(0);
});
