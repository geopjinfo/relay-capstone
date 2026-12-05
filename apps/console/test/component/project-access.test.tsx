// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ProjectGrantWrite, type Project, type ProjectGrant } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Responder } from '../support/fake-api.js';
import { renderSignedIn } from '../support/render.js';

const SETTINGS = '#/settings/admin/projects';

const project = (id: string, parent: string | null, is_default = false): Project => ({
  id: `prj_${id}`,
  workspace_id: 'ws_default',
  name: id,
  parent_id: parent === null ? null : `prj_${parent}`,
  is_default,
});

const member = (id: string, role: string) => ({
  user_id: `usr_${id}`,
  email: `${id}@example.com`,
  role,
});

function accessApi(initial: ProjectGrant[]): Record<string, Responder> {
  let grants = initial;
  return {
    'GET /ops/flags': () =>
      json(200, {
        profile: 'production',
        flags: [
          {
            name: 'RELAY_WORKSPACE_PROJECTS',
            value: true,
            source: 'env',
            graded: 'forced_off',
            description: 'Projects',
          },
        ],
      }),
    'GET /projects': () =>
      json(200, { projects: [project('default', null, true), project('a', null)] }),
    'GET /workspace/members': () =>
      json(200, {
        current_user_id: 'usr_owner',
        members: [
          member('owner', 'owner'),
          member('boss', 'admin'),
          member('ed', 'editor'),
          member('val', 'approver'),
          member('vic', 'viewer'),
        ],
      }),
    'GET /projects/prj_a/grants': () => json(200, { grants }),
    ...Object.fromEntries(
      ['ed', 'val', 'vic'].map((id) => [
        `PUT /projects/prj_a/grants/usr_${id}`,
        (call: { body?: string }) => {
          const { role } = ProjectGrantWrite.parse(JSON.parse(call.body ?? '{}'));
          const grant = { user_id: `usr_${id}`, email: `${id}@example.com`, role };
          grants = [...grants.filter((g) => g.user_id !== grant.user_id), grant];
          return json(200, grant);
        },
      ]),
    ),
    'DELETE /projects/prj_a/grants/usr_ed': () => {
      grants = grants.filter((g) => g.user_id !== 'usr_ed');
      return new Response(null, { status: 204 });
    },
  };
}

async function openAccess(name: string) {
  const user = userEvent.setup();
  await user.click(await screen.findByText(`Access for ${name}`));
  return user;
}

describe('REQ-451: per-project caps in Settings > Projects', () => {
  it('REQ-451: reads a project’s caps only once its access section is opened', async () => {
    const { calls } = renderSignedIn({ hash: SETTINGS, routes: accessApi([]) });
    await screen.findByRole('form', { name: 'a' });
    expect(calls.some((c) => c.path.endsWith('/grants'))).toBe(false);
    await openAccess('a');
    expect(await screen.findByText('No caps in a.')).toBeInTheDocument();
    expect(calls.filter((c) => c.path === '/projects/prj_a/grants')).toHaveLength(1);
  });

  it('REQ-451: an admin caps a member, and admins, owners and capped members are not offered', async () => {
    const { calls, container } = renderSignedIn({
      hash: SETTINGS,
      routes: accessApi([{ user_id: 'usr_ed', email: 'ed@example.com', role: 'viewer' }]),
    });
    const user = await openAccess('a');
    const add = within(await screen.findByRole('form', { name: 'Add a cap in a' }));
    const offered = within(add.getByLabelText('Member'))
      .getAllByRole('option')
      .map((o) => o.textContent)
      .filter((t) => t !== 'Choose a member');
    expect(offered).toEqual(['val@example.com (approver)', 'vic@example.com (viewer)']);
    await user.selectOptions(add.getByLabelText('Member'), 'usr_val');
    await user.selectOptions(add.getByLabelText('Cap'), 'viewer');
    await user.click(add.getByRole('button', { name: 'Add cap' }));
    expect(
      await screen.findByText('val@example.com is capped at viewer in a.'),
    ).toBeInTheDocument();
    expect(calls).toContainEqual(
      expect.objectContaining({
        method: 'PUT',
        path: '/projects/prj_a/grants/usr_val',
        body: JSON.stringify({ role: 'viewer' }),
      }),
    );
    const list = await screen.findByRole('list', { name: 'Caps in a' });
    await waitFor(() => {
      expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    });
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-451: changes a cap, sends nothing when it is unchanged, and removes one', async () => {
    const { calls } = renderSignedIn({
      hash: SETTINGS,
      routes: accessApi([{ user_id: 'usr_ed', email: 'ed@example.com', role: 'viewer' }]),
    });
    const user = await openAccess('a');
    const row = within(await screen.findByRole('form', { name: 'Cap for ed@example.com' }));
    await user.click(row.getByRole('button', { name: 'Save' }));
    const unchanged = await screen.findByText('No changes to ed@example.com.');
    // The outcome sits in the section and takes focus, again on a second identical press.
    expect(unchanged.closest('details')).not.toBeNull();
    await waitFor(() => {
      expect(unchanged).toHaveFocus();
    });
    row.getByRole('button', { name: 'Save' }).focus();
    await user.click(row.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(screen.getByText('No changes to ed@example.com.')).toHaveFocus();
    });
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    await user.selectOptions(row.getByLabelText('Role cap for ed@example.com'), 'approver');
    await user.click(row.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText('ed@example.com is capped at approver in a.'),
    ).toBeInTheDocument();
    const saved = within(await screen.findByRole('form', { name: 'Cap for ed@example.com' }));
    await waitFor(() => {
      expect(saved.getByLabelText('Role cap for ed@example.com')).toHaveValue('approver');
    });
    await user.click(saved.getByRole('button', { name: 'Remove cap' }));
    expect(await screen.findByText('Removed the cap on ed@example.com in a.')).toBeInTheDocument();
    expect(await screen.findByText('No caps in a.')).toBeInTheDocument();
    expect(calls).toContainEqual(
      expect.objectContaining({ method: 'DELETE', path: '/projects/prj_a/grants/usr_ed' }),
    ); // Grant routes are session-only, so no call carries the stored token.
    const grantCalls = calls.filter((c) => c.path.includes('/grants'));
    expect(new Set(grantCalls.map((c) => c.method))).toEqual(new Set(['GET', 'PUT', 'DELETE']));
    for (const call of grantCalls) expect(call.headers.get('authorization')).toBeNull();
  });

  it('REQ-451: a refused removal shows the api error and reads the caps and members again', async () => {
    const { calls } = renderSignedIn({
      hash: SETTINGS,
      routes: {
        ...accessApi([{ user_id: 'usr_ed', email: 'ed@example.com', role: 'viewer' }]),
        'DELETE /projects/prj_a/grants/usr_ed': () =>
          apiError(404, 'not_found', 'Project grant not found'),
      },
    });
    const user = await openAccess('a');
    const row = within(await screen.findByRole('form', { name: 'Cap for ed@example.com' }));
    await user.click(row.getByRole('button', { name: 'Remove cap' }));
    expect(await screen.findByText(/Project grant not found/)).toBeInTheDocument();
    await waitFor(() => {
      expect(calls.filter((c) => c.path === '/projects/prj_a/grants')).toHaveLength(2);
      expect(calls.filter((c) => c.path === '/workspace/members')).toHaveLength(2);
    });
    expect(screen.queryByText(/^Removed the cap/)).toBeNull();
  });

  it('REQ-451: a refused cap shows the api error and reads the caps and members again', async () => {
    const { calls } = renderSignedIn({
      hash: SETTINGS,
      routes: {
        ...accessApi([]),
        'PUT /projects/prj_a/grants/usr_vic': () =>
          apiError(409, 'project_grant_invalid', 'Admins and owners cannot be capped'),
      },
    });
    const user = await openAccess('a');
    const add = within(await screen.findByRole('form', { name: 'Add a cap in a' }));
    await user.selectOptions(add.getByLabelText('Member'), 'usr_vic');
    await user.click(add.getByRole('button', { name: 'Add cap' }));
    expect(await screen.findByText(/cannot be capped/)).toBeInTheDocument();
    await waitFor(() => {
      expect(calls.filter((c) => c.path === '/projects/prj_a/grants')).toHaveLength(2);
      expect(calls.filter((c) => c.path === '/workspace/members')).toHaveLength(2);
    });
    expect(screen.queryByText(/is capped at/)).toBeNull();
  });

  it('REQ-451: adding without picking a member says so and sends nothing', async () => {
    const { calls } = renderSignedIn({ hash: SETTINGS, routes: accessApi([]) });
    const user = await openAccess('a');
    const add = within(await screen.findByRole('form', { name: 'Add a cap in a' }));
    await user.click(add.getByRole('button', { name: 'Add cap' }));
    expect(await screen.findByText('Pick a member to cap.')).toBeInTheDocument();
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('REQ-451: a member without admin access sees no access sections', async () => {
    renderSignedIn({
      hash: SETTINGS,
      routes: {
        ...accessApi([]),
        'GET /audit-events?limit=1': () => apiError(403, 'forbidden', 'No'),
      },
    });
    await screen.findByRole('list', { name: 'Projects' });
    expect(screen.queryByText(/^Access for/)).toBeNull();
  });
});
