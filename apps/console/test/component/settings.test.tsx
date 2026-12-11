// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { followPreferencesFromOtherTabs } from '../../src/app/settings.js';
import { queryKeys } from '../../src/hooks/query-keys.js';
import { axeViolations } from '../support/axe.js';
import { apiError, json } from '../support/fake-api.js';
import { renderConsole, renderSignedIn, TEST_SESSION } from '../support/render.js';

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

/** Revoking a key asks for its name first (REQ-362). */
async function typeAndRevoke(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  const dialog = within(await screen.findByRole('alertdialog'));
  await user.type(dialog.getByRole('textbox', { name: 'Type Deploy to confirm' }), 'Deploy');
  await user.click(dialog.getByRole('button', { name: 'Revoke' }));
}

afterEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.motion;
  delete document.documentElement.dataset.view;
});

it('REQ-252, REQ-084: the keyboard account menu closes and Members and roles is accessible from Settings', async () => {
  const user = userEvent.setup();
  renderSignedIn({ hash: '#/workflows' });
  const account = await screen.findByRole('button', { name: 'Ops' });
  account.focus();
  await user.keyboard('{Enter}');
  expect(await screen.findByRole('menuitem', { name: 'Sign out' })).toBeInTheDocument();
  await user.keyboard('{Escape}');
  expect(account).toHaveFocus();
  await user.click(screen.getByRole('link', { name: 'Settings' }));
  await user.click(await screen.findByRole('link', { name: 'Members and roles' }));
  expect(await screen.findByRole('heading', { name: 'Members and roles' })).toBeInTheDocument();
  expect(await screen.findByText('viewer', { selector: 'td' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Member audit log' })).toHaveAttribute(
    'href',
    '#/settings/audit?area=members',
  );
  await waitFor(() => {
    expect(screen.queryByRole('menu', { hidden: true })).not.toBeInTheDocument();
  });
  expect(await axeViolations(document.body)).toEqual([]);
});

it.each(['', ' \t '])('REQ-252: the account menu uses email for display name %j', async (name) => {
  const user = userEvent.setup();
  renderSignedIn({
    hash: '#/settings/appearance',
    routes: {
      'GET /auth/session': () =>
        json(
          200,
          { ...TEST_SESSION, user: { ...TEST_SESSION.user, display_name: name } },
          {
            'x-relay-event-session': 'a'.repeat(64),
          },
        ),
    },
  });
  const account = await screen.findByRole('button', { name: TEST_SESSION.user.email });
  expect(account).toHaveTextContent(TEST_SESSION.user.email);
  account.focus();
  await user.keyboard('{Enter}');
  expect(await screen.findByRole('menuitem', { name: 'Sign out' })).toBeInTheDocument();
});

it('REQ-252, REQ-084: API keys can be created, copied once by keyboard, audited and revoked', async () => {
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
  expect(await axeViolations(document.body)).toEqual([]);
  await user.type(screen.getByLabelText('Key name'), 'Deploy');
  await user.click(screen.getByRole('button', { name: 'Create API key' }));
  expect(screen.getByRole('alert')).toHaveTextContent('choose at least one scope');
  expect(calls.some((call) => call.method === 'POST')).toBe(false);
  await user.click(screen.getByLabelText('runs:read'));
  await user.click(screen.getByRole('button', { name: 'Create API key' }));
  expect(await screen.findByText('rly_test_one_time_value')).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'API key created' })).toHaveFocus();
  await user.tab();
  expect(screen.getByRole('button', { name: 'Copy API key' })).toHaveFocus();
  await user.keyboard('{Enter}');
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
  await typeAndRevoke(user);
  expect(await screen.findByText('Revoked')).toBeInTheDocument();
});

it('REQ-437: API keys uses preview panels and a table list', async () => {
  renderSignedIn({
    hash: '#/settings/api-keys',
    routes: { 'GET /api-keys': () => json(200, { api_keys: [KEY] }) },
  });
  const list = await screen.findByRole('region', { name: 'API keys table' });
  expect(within(list).getByRole('columnheader', { name: 'Name' })).toBeInTheDocument();
  expect(within(list).getByRole('columnheader', { name: 'Scopes' })).toBeInTheDocument();
  expect(within(list).getByText('runs:read')).toHaveClass('font-mono');
  const create = screen.getByRole('button', { name: 'Create API key' });
  const createPanel = create.closest<HTMLElement>('[data-panel]');
  expect(createPanel).not.toBeNull();
  expect(
    within(createPanel ?? document.createElement('div')).getByRole('heading', {
      name: 'Create an API key',
    }),
  ).toBeInTheDocument();
});

it('REQ-252: leaving while key creation is pending requires confirmation and discards a late key', async () => {
  const user = userEvent.setup();
  let release: () => void = () => undefined;
  const response = new Promise<Response>((resolve) => {
    release = () => {
      resolve(json(201, { ...KEY, key: 'rly_test_late_value' }));
    };
  });
  let keys: (typeof KEY)[] = [];
  const { calls, queryClient } = renderSignedIn({
    hash: '#/settings/appearance',
    routes: {
      'GET /api-keys': () => json(200, { api_keys: keys }),
      'POST /api-keys': async () => {
        const created = await response;
        keys = [KEY];
        return created;
      },
    },
  });
  const reload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  await user.click(await screen.findByRole('link', { name: 'Settings' }));
  await user.click(await screen.findByRole('link', { name: 'API keys' }));
  expect(await screen.findByLabelText('Key name')).toBeInTheDocument();
  expect(reload()).toBe(true);
  await user.type(screen.getByLabelText('Key name'), 'Deploy');
  await user.click(screen.getByLabelText('runs:read'));
  const create = screen.getByRole('button', { name: 'Create API key' });
  await user.click(create);
  expect(create).toBeDisabled();

  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  try {
    const workflows = screen.getByRole('link', { name: 'Workflows' });
    await user.click(workflows);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(window.location.hash).toBe('#/settings/admin/api-keys');
    expect(create).toBeInTheDocument();
    expect(reload()).toBe(false);

    window.history.back();
    await waitFor(() => {
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(window.location.hash).toBe('#/settings/admin/api-keys');
    });
    expect(create).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Ops' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
    expect(confirm).toHaveBeenCalledTimes(3);
    expect(calls.some((call) => call.path === '/auth/logout')).toBe(false);
    await waitFor(() => {
      expect(screen.queryByRole('menu', { hidden: true })).not.toBeInTheDocument();
    });

    confirm.mockReturnValue(true);
    await user.click(await screen.findByRole('link', { name: 'Members and roles' }));
    expect(await screen.findByRole('heading', { name: 'Members and roles' })).toBeInTheDocument();
    expect(confirm).toHaveBeenCalledTimes(4);
    expect(reload()).toBe(true);

    release();
    await waitFor(() => {
      expect(queryClient.isMutating()).toBe(0);
    });
    await user.click(await screen.findByRole('link', { name: 'API keys' }));
    expect(await screen.findByText(KEY.prefix)).toBeInTheDocument();
    expect(screen.queryByText('rly_test_late_value')).not.toBeInTheDocument();
  } finally {
    confirm.mockRestore();
  }
});

it('REQ-432: an Admin anchor preserves the page title and protects pending API key creation on sign-out', async () => {
  const user = userEvent.setup();
  let release: () => void = () => undefined;
  const response = new Promise<Response>((resolve) => {
    release = () => {
      resolve(json(201, { ...KEY, key: 'rly_test_anchored_value' }));
    };
  });
  const { calls } = renderSignedIn({
    hash: '#/settings/admin/api-keys#admin-title',
    routes: {
      'GET /api-keys': () => json(200, { api_keys: [] }),
      'POST /api-keys': () => response,
    },
  });
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  try {
    await user.type(await screen.findByLabelText('Key name'), 'Anchored key');
    await user.click(screen.getByLabelText('runs:read'));
    await user.click(screen.getByRole('button', { name: 'Create API key' }));
    await user.click(screen.getByRole('button', { name: 'Ops' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
    expect(document.title).toBe('API keys · Relay');
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('still being created'));
    expect(calls.some(({ path }) => path === '/auth/logout')).toBe(false);
    release();
    expect(await screen.findByText('rly_test_anchored_value')).toBeInTheDocument();
  } finally {
    release();
    confirm.mockRestore();
  }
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

it('REQ-252: Appearance lists its choices as rows of one panel under a page head', async () => {
  renderSignedIn({ hash: '#/settings/appearance' });
  const theme = await screen.findByLabelText('Theme');
  const panel = theme.closest('[data-panel]');
  if (!(panel instanceof HTMLElement)) throw new Error('no panel');
  expect(within(panel).getByRole('heading', { name: 'On this device' })).toBeInTheDocument();
  for (const name of ['Contrast', 'Motion', 'View'])
    expect(within(panel).getByLabelText(name).closest('li')).not.toBeNull();
  expect(screen.getByText('Settings · You')).toHaveAttribute('data-eyebrow');
});

it('REQ-252, REQ-084: Appearance applies and restores theme, motion and view with accessible controls', async () => {
  const user = userEvent.setup();
  const { unmount } = renderSignedIn({ hash: '#/settings/appearance' });
  const theme = await screen.findByLabelText('Theme');
  expect(await axeViolations(document.body)).toEqual([]);
  await user.selectOptions(theme, 'dark');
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

it('REQ-309: Contrast explains its choices and puts More on the page', async () => {
  const user = userEvent.setup();
  renderSignedIn({ hash: '#/settings/appearance' });
  const contrast = await screen.findByLabelText('Contrast');
  expect(contrast).toHaveValue('system');
  expect(contrast).toHaveAccessibleDescription(/System follows your device's contrast setting/);
  await user.selectOptions(contrast, 'more');
  expect(document.documentElement).toHaveAttribute('data-contrast', 'more');
  expect(window.localStorage.getItem('relay.appearance.contrast')).toBe('more');
  await user.selectOptions(contrast, 'system');
  expect(document.documentElement).toHaveAttribute('data-contrast', 'system');
});

it('REQ-348: Motion explains its choices and follows a choice made in another tab', async () => {
  renderSignedIn({ hash: '#/settings/appearance' });
  const motion = await screen.findByLabelText('Motion');
  expect(motion).toHaveValue('system');
  expect(motion).toHaveAccessibleDescription(/System follows your device's reduce motion setting/);
  window.localStorage.setItem('relay.appearance.motion', 'reduced');
  const stop = followPreferencesFromOtherTabs(window);
  window.dispatchEvent(
    new StorageEvent('storage', { key: 'relay.appearance.motion', newValue: 'reduced' }),
  );
  await waitFor(() => {
    expect(motion).toHaveValue('reduced');
  });
  expect(document.documentElement).toHaveAttribute('data-motion', 'reduced');
  stop();
});

it('REQ-252: API keys explains a disabled endpoint and hides the create form', async () => {
  renderSignedIn({
    hash: '#/settings/api-keys',
    routes: { 'GET /api-keys': () => apiError(404, 'not_found', 'Route disabled') },
  });
  expect(
    await screen.findByText('API keys are unavailable in this environment.'),
  ).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Create API key' })).not.toBeInTheDocument();
});

it('REQ-252: API keys retries a broken list and reports a conflicting key name', async () => {
  const user = userEvent.setup();
  let reads = 0;
  const { calls } = renderSignedIn({
    hash: '#/settings/api-keys',
    routes: {
      'GET /api-keys': () =>
        ++reads === 1
          ? apiError(500, 'internal_error', 'Could not load API keys')
          : json(200, { api_keys: [] }),
      'POST /api-keys': () => apiError(409, 'conflict', 'That key name is already in use'),
    },
  });
  const error = await screen.findByRole('alert');
  expect(error).toHaveTextContent('Could not load API keys');
  await user.click(within(error).getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('No API keys yet.')).toBeInTheDocument();
  const create = screen.getByRole('button', { name: 'Create API key' });
  await user.type(screen.getByLabelText('Key name'), 'Deploy');
  await user.click(create);
  expect(calls.some(({ method }) => method === 'POST')).toBe(false);
  await user.click(screen.getByLabelText('runs:read'));
  const expiry = '2027-01-02T10:30';
  await user.type(screen.getByLabelText('Expires (optional, local time)'), expiry);
  await user.click(create);
  expect(await screen.findByText('That key name is already in use')).toBeInTheDocument();
  expect(screen.getByLabelText('Key name')).toHaveValue('Deploy');
  expect(calls.find(({ method }) => method === 'POST')?.body).toBe(
    JSON.stringify({
      name: 'Deploy',
      scopes: ['runs:read'],
      expires_at: new Date(expiry).toISOString(),
    }),
  );
});

it('REQ-252: a failed API key refresh and revoke leave the key visible with separate errors', async () => {
  const user = userEvent.setup();
  let fail = false;
  const { queryClient } = renderSignedIn({
    hash: '#/settings/api-keys',
    routes: {
      'GET /api-keys': () =>
        fail
          ? apiError(502, 'bad_gateway', 'Could not refresh API keys')
          : json(200, { api_keys: [KEY] }),
      'POST /api-keys/key_1/revoke': () => apiError(409, 'conflict', 'Could not revoke the key'),
    },
  });
  const revoke = await screen.findByRole('button', { name: 'Revoke Deploy' });
  fail = true;
  await queryClient.invalidateQueries({ queryKey: queryKeys.apiKeys() });
  const refreshError = await screen.findByText('Could not refresh API keys');
  expect(screen.getByText(KEY.prefix)).toBeInTheDocument();
  fail = false;
  await user.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Try again' }));
  await waitFor(() => {
    expect(refreshError).not.toBeInTheDocument();
  });
  await user.click(revoke);
  await typeAndRevoke(user);
  expect(await screen.findByText('Could not revoke the key')).toBeInTheDocument();
  expect(revoke).toBeEnabled();
  expect(screen.queryByText('Revoked', { exact: true })).not.toBeInTheDocument();
});

it('REQ-252: an Appearance choice says Saved beside its own field and announces it', async () => {
  const user = userEvent.setup();
  renderSignedIn({ hash: '#/settings/appearance' });
  const theme = await screen.findByLabelText('Theme');
  expect(screen.queryByText('Saved')).toBeNull();
  await user.selectOptions(theme, 'dark');
  const status = screen.getByText('Saved').closest('[role="status"]');
  expect(status).not.toBeNull();
  expect(theme.closest('div')).toContainElement(status instanceof HTMLElement ? status : null);
  expect(document.querySelectorAll('[data-saved-mark] svg')).toHaveLength(1);
  await user.selectOptions(screen.getByLabelText('Motion'), 'reduced');
  expect(screen.getAllByText('Saved')).toHaveLength(2);
  expect(await axeViolations(document.body)).toEqual([]);
});
