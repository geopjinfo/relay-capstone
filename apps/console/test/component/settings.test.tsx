// @vitest-environment jsdom
import '../support/dom.js';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it } from 'vitest';
import { apiError, json } from '../support/fake-api.js';
import { renderConsole, renderSignedIn } from '../support/render.js';

const KEY = {
  id: 'key_1',
  name: 'Deploy',
  prefix: 'rly_test_example',
  scopes: ['runs:read'],
  created_at: '2026-11-29T10:00:00Z',
  expires_at: null,
  revoked_at: null,
  last_used_at: null,
};

afterEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.motion;
  delete document.documentElement.dataset.view;
});

it('REQ-252: the account menu opens settings and Escape returns focus', async () => {
  const user = userEvent.setup();
  renderSignedIn({ hash: '#/workflows' });
  const account = await screen.findByRole('button', { name: 'Ops' });
  account.focus();
  await user.keyboard('{Enter}');
  expect(await screen.findByRole('menuitem', { name: 'Sign out' })).toBeInTheDocument();
  await user.keyboard('{Escape}');
  expect(account).toHaveFocus();
  await user.click(account);
  await user.click(await screen.findByRole('menuitem', { name: 'Members and roles' }));
  expect(await screen.findByRole('heading', { name: 'Members and roles' })).toBeInTheDocument();
  expect(screen.getByText('viewer')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Member audit log' })).toHaveAttribute(
    'href',
    '#/settings/audit?area=members',
  );
});

it('REQ-252: API keys can be created, copied once, audited and revoked', async () => {
  const user = userEvent.setup();
  let keys: (typeof KEY | (Omit<typeof KEY, 'revoked_at'> & { revoked_at: string }))[] = [];
  const { calls, queryClient } = renderSignedIn({
    hash: '#/settings/api-keys',
    routes: {
      'GET /api-keys': () => json(200, { api_keys: keys }),
      'POST /api-keys': () => {
        keys = [KEY];
        return json(201, { ...KEY, key: 'rly_test_one_time_value' });
      },
      'POST /api-keys/key_1/revoke': () => {
        keys = [{ ...KEY, revoked_at: '2026-11-29T11:00:00Z' }];
        return json(200, keys[0]);
      },
    },
  });
  expect(await screen.findByText('No API keys yet.')).toBeInTheDocument();
  await user.type(screen.getByLabelText('Key name'), 'Deploy');
  await user.click(screen.getByRole('button', { name: 'Create API key' }));
  expect(screen.getByRole('alert')).toHaveTextContent('choose at least one scope');
  expect(calls.some((call) => call.method === 'POST')).toBe(false);
  await user.click(screen.getByLabelText('runs:read'));
  await user.click(screen.getByRole('button', { name: 'Create API key' }));
  expect(await screen.findByText('rly_test_one_time_value')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Copy API key' }));
  expect(await navigator.clipboard.readText()).toBe('rly_test_one_time_value');
  expect(
    JSON.stringify(
      queryClient
        .getMutationCache()
        .getAll()
        .map((m) => m.state.data),
    ),
  ).not.toContain('rly_test_one_time_value');
  expect(calls.find((call) => call.method === 'POST')?.body).toBe(
    JSON.stringify({ name: 'Deploy', scopes: ['runs:read'] }),
  );
  await user.click(screen.getByRole('button', { name: 'Done' }));
  expect(screen.queryByText('rly_test_one_time_value')).not.toBeInTheDocument();
  expect(await screen.findByRole('link', { name: 'Audit history for Deploy' })).toHaveAttribute(
    'href',
    '#/settings/audit?area=api_keys&target=key_1',
  );
  await user.click(screen.getByRole('button', { name: 'Revoke Deploy' }));
  await user.click(
    within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }),
  );
  expect(calls.some((call) => call.path.endsWith('/revoke'))).toBe(false);
  await user.click(screen.getByRole('button', { name: 'Revoke Deploy' }));
  await user.click(
    within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Revoke' }),
  );
  expect(await screen.findByText('Revoked')).toBeInTheDocument();
});

it('REQ-252: a viewer sees why API keys are unavailable', async () => {
  renderSignedIn({
    hash: '#/settings/api-keys',
    routes: { 'GET /api-keys': () => apiError(403, 'forbidden', 'Viewer role') },
  });
  expect(
    await screen.findByText('Only admins and owners can manage API keys.'),
  ).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Create API key' })).not.toBeInTheDocument();
});

it('REQ-252: a token tab makes no settings API calls', async () => {
  const { calls } = renderConsole({ hash: '#/settings/api-keys' });
  expect(await screen.findByText('Settings need a signed-in session.')).toBeInTheDocument();
  expect(calls).toHaveLength(0);
});

it('REQ-252: Appearance applies and restores theme, motion and view', async () => {
  const user = userEvent.setup();
  const { unmount } = renderSignedIn({ hash: '#/settings/appearance' });
  await user.selectOptions(await screen.findByLabelText('Theme'), 'dark');
  await user.selectOptions(screen.getByLabelText('Motion'), 'reduced');
  await user.selectOptions(screen.getByLabelText('View'), 'simple');
  expect(document.documentElement).toHaveAttribute('data-theme', 'dark');
  expect(document.documentElement).toHaveAttribute('data-motion', 'reduced');
  expect(document.documentElement).toHaveAttribute('data-view', 'simple');
  unmount();
  delete document.documentElement.dataset.theme;
  renderSignedIn({ hash: '#/settings/appearance' });
  expect(await screen.findByLabelText('Theme')).toHaveValue('dark');
  expect(document.documentElement).toHaveAttribute('data-theme', 'dark');
  await user.selectOptions(screen.getByLabelText('Theme'), 'system');
  await user.selectOptions(screen.getByLabelText('Motion'), 'full');
  expect(document.documentElement).toHaveAttribute('data-theme', 'system');
  expect(document.documentElement).toHaveAttribute('data-motion', 'full');
});
