// @vitest-environment jsdom
import '../support/dom.js';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import { apiError, json } from '../support/fake-api.js';
import { renderSignedIn } from '../support/render.js';

const owner = { user_id: 'usr_owner', email: 'owner@example.com', role: 'owner' };
const viewer = { user_id: 'usr_viewer', email: 'viewer@example.com', role: 'viewer' };
const admin = { user_id: 'usr_admin', email: 'admin@example.com', role: 'admin' };
const path = '/workspace/members';
const expiry = '2026-12-05T12:00:00.000Z';

it('REQ-435: an owner edits and removes members and can dismiss the one-time invite token', async () => {
  const user = userEvent.setup();
  let members = [owner, viewer];
  const { calls } = renderSignedIn({
    hash: '#/settings/admin/members',
    routes: {
      [`GET ${path}`]: () => json(200, { current_user_id: owner.user_id, members }),
      [`PATCH ${path}/usr_viewer`]: () => {
        const changed = { ...viewer, role: 'editor' };
        members = [owner, changed];
        return json(200, changed);
      },
      [`DELETE ${path}/usr_viewer`]: () => {
        members = [owner];
        return new Response(null, { status: 204 });
      },
      'POST /workspace/invites': () => json(201, { token: 'one-time-token', expires_at: expiry }),
    },
  });
  const row = within(await screen.findByRole('row', { name: /viewer@example/ }));
  expect(
    within(screen.getByRole('row', { name: /owner@example/ })).queryByRole('button'),
  ).toBeNull();
  await user.selectOptions(row.getByRole('combobox'), 'editor');
  await user.click(row.getByRole('button', { name: 'Save role' }));
  await screen.findByText('Role saved.');
  await user.click(row.getByRole('button', { name: 'Remove' }));
  await user.click(screen.getByRole('button', { name: 'Confirm removal' }));
  await screen.findByText('Member removed.');
  expect(screen.queryByRole('row', { name: /viewer@example/ })).toBeNull();
  await user.type(screen.getByLabelText('Invite email'), 'new@example.com');
  await user.selectOptions(screen.getByLabelText('Invite role'), 'owner');
  await user.click(screen.getByRole('button', { name: 'Create invitation' }));
  expect(await screen.findByDisplayValue('one-time-token')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Dismiss token' }));
  expect(screen.queryByDisplayValue('one-time-token')).toBeNull();
  expect(calls).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        method: 'PATCH',
        path: `${path}/usr_viewer`,
        body: JSON.stringify({ role: 'editor' }),
      }),
      expect.objectContaining({
        method: 'POST',
        path: '/workspace/invites',
        body: JSON.stringify({ email: 'new@example.com', role: 'owner' }),
      }),
    ]),
  );
});

it('REQ-435: admins cannot manage owners and an invite failure leaves the form usable', async () => {
  const user = userEvent.setup();
  renderSignedIn({
    hash: '#/settings/admin/members',
    routes: {
      [`GET ${path}`]: () => json(200, { current_user_id: admin.user_id, members: [owner, admin] }),
      'POST /workspace/invites': () =>
        apiError(409, 'revision_conflict', 'This email is already a member'),
    },
  });
  expect(
    within(await screen.findByRole('row', { name: /owner@example/ })).queryByRole('button'),
  ).toBeNull();
  expect(
    within(screen.getByLabelText('Invite role')).queryByRole('option', { name: 'owner' }),
  ).toBeNull();
  await user.type(screen.getByLabelText('Invite email'), 'owner@example.com');
  await user.click(screen.getByRole('button', { name: 'Create invitation' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('This email is already a member');
  expect(screen.getByLabelText('Invite email')).toHaveValue('owner@example.com');
});

it.each(['graded', 'viewer'])(
  'REQ-435: %s Admin does not request the roster or show member controls',
  async (mode) => {
    const { calls } = renderSignedIn({
      hash: '#/settings/admin/members',
      routes: {
        'GET /ops/flags': () =>
          json(200, { profile: mode === 'graded' ? 'graded' : 'production', flags: [] }),
        'GET /audit-events?limit=1': () => apiError(403, 'forbidden', 'Viewer role'),
      },
    });
    await screen.findByText(
      mode === 'graded'
        ? 'Admin is read-only in the graded profile.'
        : 'Only admins and owners can manage members.',
    );
    expect(screen.queryByLabelText('Invite email')).toBeNull();
    expect(calls.some((call) => call.path === path)).toBe(false);
  },
);

it('REQ-435: the roster can retry and cancelling a removal leaves the member in place', async () => {
  const user = userEvent.setup();
  let unavailable = true;
  const other = { ...owner, user_id: 'usr_second_owner', email: 'second@example.com' };
  const { calls } = renderSignedIn({
    hash: '#/settings/admin/members',
    routes: {
      [`GET ${path}`]: () =>
        unavailable
          ? apiError(404, 'not_found', 'Roster unavailable')
          : json(200, { current_user_id: owner.user_id, members: [owner, other] }),
    },
  });
  expect(await screen.findByRole('alert')).toHaveTextContent('Roster unavailable');
  unavailable = false;
  await user.click(screen.getByRole('button', { name: 'Try again' }));
  const row = within(await screen.findByRole('row', { name: /second@example/ }));
  await user.click(row.getByRole('button', { name: 'Save role' }));
  await user.click(row.getByRole('button', { name: 'Remove' }));
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(row.getByText('owner', { selector: 'td' })).toBeInTheDocument();
  expect(calls.some(({ method }) => method === 'PATCH' || method === 'DELETE')).toBe(false);
});

it('REQ-435: an invitation token is discarded when the browser leaves the document', async () => {
  const user = userEvent.setup();
  renderSignedIn({
    hash: '#/settings/admin/members',
    routes: {
      [`GET ${path}`]: () => json(200, { current_user_id: admin.user_id, members: [owner, admin] }),
      'POST /workspace/invites': () => json(201, { token: 'one-time-token', expires_at: expiry }),
    },
  });
  await user.type(await screen.findByLabelText('Invite email'), 'new@example.com');
  await user.click(screen.getByRole('button', { name: 'Create invitation' }));
  expect(await screen.findByDisplayValue('one-time-token')).toBeInTheDocument();
  fireEvent(window, new Event('pagehide'));
  fireEvent(window, new Event('pageshow'));
  expect(screen.queryByDisplayValue('one-time-token')).toBeNull();
});

it('REQ-435: the roster refuses access when the current session loses management permission', async () => {
  renderSignedIn({
    hash: '#/settings/admin/members',
    routes: {
      [`GET ${path}`]: () => apiError(403, 'forbidden', 'No access'),
    },
  });
  expect(await screen.findByText('Only admins and owners can manage members.')).toBeInTheDocument();
  expect(screen.queryByLabelText('Invite email')).toBeNull();
});

it('REQ-435: a late invitation response does not reveal its token after a page restore', async () => {
  const user = userEvent.setup();
  let finish!: (response: Response) => void;
  const response = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  renderSignedIn({
    hash: '#/settings/admin/members',
    routes: {
      [`GET ${path}`]: () => json(200, { current_user_id: admin.user_id, members: [owner, admin] }),
      'POST /workspace/invites': () => response,
    },
  });
  await user.type(await screen.findByLabelText('Invite email'), 'new@example.com');
  const issue = screen.getByRole('button', { name: 'Create invitation' });
  await user.click(issue);
  expect(issue).toBeDisabled();
  fireEvent(window, new Event('pagehide'));
  fireEvent(window, new Event('pageshow'));
  fireEvent(window, new Event('pageshow'));
  finish(json(201, { token: 'late-token', expires_at: expiry }));
  await waitFor(() => {
    expect(issue).toBeEnabled();
  });
  expect(screen.queryByDisplayValue('late-token')).toBeNull();
});

it('REQ-435: a Members 401 ends the session and clears the roster cache', async () => {
  const user = userEvent.setup();
  const { calls, queryClient } = renderSignedIn({
    hash: '#/settings/admin/members',
    routes: {
      [`GET ${path}`]: () =>
        json(200, { current_user_id: owner.user_id, members: [owner, viewer] }),
      [`PATCH ${path}/usr_viewer`]: () => apiError(401, 'unauthorized', 'Expired session'),
    },
  });
  const row = within(await screen.findByRole('row', { name: /viewer@example/ }));
  await user.selectOptions(row.getByRole('combobox'), 'editor');
  await user.click(row.getByRole('button', { name: 'Save role' }));
  expect(await screen.findByRole('heading', { name: 'Sign in to Relay' })).toBeInTheDocument();
  expect(queryClient.getQueryCache().getAll()).toEqual([]);
  expect(calls.find((call) => call.method === 'PATCH')?.headers.get('authorization')).toBeNull();
});

it('REQ-435: the roster sits in a Members panel that counts people and marks you', async () => {
  renderSignedIn({
    hash: '#/settings/admin/members',
    routes: {
      [`GET ${path}`]: () =>
        json(200, { current_user_id: owner.user_id, members: [owner, viewer] }),
    },
  });
  const roster = await screen.findByRole('region', { name: 'Workspace roster' });
  const panel = roster.closest<HTMLElement>('[data-panel]');
  expect(panel).toHaveAccessibleName('Members');
  expect(within(panel ?? document.createElement('div')).getByText('2 people')).toBeInTheDocument();
  expect(
    within(screen.getByRole('row', { name: /owner@example/ })).getByText('you'),
  ).toBeInTheDocument();
  expect(screen.getByLabelText('Invite email').closest('[data-panel]')).toHaveAccessibleName(
    'Invite a member',
  );
});
