// @vitest-environment jsdom
import '../support/dom.js';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MyOrgs, OrgWorkspace } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { pageHeading, renderSignedIn } from '../support/render.js';

const AT = '2026-12-16T10:00:00.000Z';
const projectsOn = () =>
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
  });
const MY_ORGS: MyOrgs = {
  orgs: [
    {
      id: 'org_1',
      slug: 'acme',
      name: 'Acme',
      role: 'owner',
      personal: false,
      workspaces: [
        { id: 'ws_1', slug: 'prod', name: 'Production', role: 'owner', archived: false },
      ],
    },
  ],
  last_used: { org_id: 'org_1', workspace_id: 'ws_1' },
  can_create_org: true,
};
const PROD: OrgWorkspace = {
  id: 'ws_1',
  slug: 'prod',
  name: 'Production',
  members: 4,
  runs_this_period: 1250,
  archived: false,
  created_at: AT,
};
const OLD: OrgWorkspace = { ...PROD, id: 'ws_2', slug: 'old', name: 'Old', archived: true };

function open(routes: Record<string, Responder> = {}) {
  return renderSignedIn({
    hash: '#/settings/admin/workspaces',
    routes: {
      'GET /ops/flags': projectsOn,
      'GET /me/orgs': () => json(200, MY_ORGS),
      'GET /orgs/acme/workspaces': () => json(200, { workspaces: [PROD, OLD] }),
      ...routes,
    },
  });
}

const sent = (calls: Recorded[], method: string, path: string): unknown =>
  JSON.parse(calls.find((c) => c.method === method && c.path === path)?.body ?? 'null');

describe('v3 organization workspaces (REQ-730)', () => {
  it('REQ-730: lists the workspaces with members, runs and archived state', async () => {
    open();
    await pageHeading('Workspaces');
    const table = within(
      await screen.findByRole('region', { name: 'Workspaces in this organization' }),
    );
    expect(table.getByRole('rowheader', { name: /^Production/ })).toBeInTheDocument();
    expect(table.getAllByText('1,250')).toHaveLength(2);
    expect(table.getByRole('rowheader', { name: /Old\s*\(archived\)/ })).toBeInTheDocument();
    expect(table.getByRole('button', { name: /Restore\s*Old/ })).toBeInTheDocument();
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-730: create suggests a slug from the name and waits for it to be free', async () => {
    const user = userEvent.setup();
    const view = open({
      'GET /slugs/check?kind=workspace&slug=staging-eu&org=acme': () =>
        json(200, { slug: 'staging-eu', available: true, reason: null }),
      'GET /slugs/check?kind=workspace&slug=prod&org=acme': () =>
        json(200, { slug: 'prod', available: false, reason: 'taken' }),
      'POST /orgs/acme/workspaces': () => json(201, { ...PROD, id: 'ws_3', slug: 'staging-eu' }),
    });
    await user.click(await screen.findByRole('button', { name: 'New workspace' }));
    const dialog = within(await screen.findByRole('alertdialog', { name: 'New workspace' }));
    await user.type(dialog.getByLabelText('Name'), 'Staging EU');
    const address = dialog.getByLabelText('Address');
    expect(address).toHaveValue('staging-eu');
    expect(await dialog.findByText('Available.')).toBeInTheDocument();
    await user.clear(address);
    await user.type(address, 'prod');
    expect(await dialog.findByText('Already taken. Try another.')).toBeInTheDocument();
    await user.clear(address);
    await user.type(address, 'login');
    expect(dialog.getByText('That word is reserved. Try another.')).toBeInTheDocument();
    await user.clear(address);
    await user.type(address, '-x');
    expect(dialog.getByText(/Use 3 to 40 lower-case letters/)).toBeInTheDocument();
    expect(address).toHaveAttribute('aria-invalid', 'true');
    expect(dialog.getByRole('button', { name: 'Create workspace' })).toBeDisabled();
    await user.clear(address);
    await user.type(address, 'staging-eu');
    expect(await dialog.findByText('Available.')).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Create workspace' }));
    expect(await screen.findByText('Workspace created.')).toBeInTheDocument();
    expect(sent(view.calls, 'POST', '/orgs/acme/workspaces')).toEqual({
      name: 'Staging EU',
      slug: 'staging-eu',
    });
  });

  it('REQ-730: a taken slug offers the next free-looking one in one click', async () => {
    const user = userEvent.setup();
    const view = open({
      'GET /slugs/check?kind=workspace&slug=acme&org=acme': () =>
        json(200, { slug: 'acme', available: false, reason: 'taken' }),
      'GET /slugs/check?kind=workspace&slug=acme-2&org=acme': () =>
        json(200, { slug: 'acme-2', available: true, reason: null }),
    });
    await user.click(await screen.findByRole('button', { name: 'New workspace' }));
    const dialog = within(await screen.findByRole('alertdialog', { name: 'New workspace' }));
    await user.type(dialog.getByLabelText('Name'), 'Acme');
    expect(await dialog.findByText('Already taken. Try another.')).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Use acme-2' }));
    expect(dialog.getByLabelText('Address')).toHaveValue('acme-2');
    expect(await dialog.findByText('Available.')).toBeInTheDocument();
    await user.type(dialog.getByLabelText('Name'), ' Labs');
    expect(dialog.getByLabelText('Address')).toHaveValue('acme-2');
    expect(
      view.calls.some(
        (call) =>
          call.method === 'GET' &&
          call.path === '/slugs/check?kind=workspace&slug=acme-2&org=acme',
      ),
    ).toBe(true);
  });

  it('REQ-730: a refused create shows inside the dialog, and reopening starts empty', async () => {
    const user = userEvent.setup();
    open({
      'GET /slugs/check?kind=workspace&slug=staging-eu&org=acme': () =>
        json(200, { slug: 'staging-eu', available: true, reason: null }),
      'POST /orgs/acme/workspaces': () => apiError(409, 'conflict', 'That address was just taken'),
    });
    await user.click(await screen.findByRole('button', { name: 'New workspace' }));
    let dialog = within(await screen.findByRole('alertdialog', { name: 'New workspace' }));
    await user.type(dialog.getByLabelText('Name'), 'Staging EU');
    expect(await dialog.findByText('Available.')).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Create workspace' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('That address was just taken');
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    await user.click(await screen.findByRole('button', { name: 'New workspace' }));
    dialog = within(await screen.findByRole('alertdialog', { name: 'New workspace' }));
    expect(dialog.getByLabelText('Name')).toHaveValue('');
    expect(dialog.queryByRole('alert')).toBeNull();
  });

  it('REQ-730: renames a workspace', async () => {
    const user = userEvent.setup();
    const view = open({ 'PATCH /orgs/acme/workspaces/prod': () => json(200, PROD) });
    await user.click(await screen.findByRole('button', { name: /Rename\s*Production/ }));
    const field = screen.getByLabelText('New name for Production');
    await user.clear(field);
    await user.type(field, 'Live');
    await user.click(screen.getByRole('button', { name: 'Save name' }));
    expect(await screen.findByText('Workspace renamed.')).toBeInTheDocument();
    // Focus goes back to the row's Rename button, not the page body.
    expect(screen.getByRole('button', { name: /Rename\s*Production/ })).toHaveFocus();
    expect(sent(view.calls, 'PATCH', '/orgs/acme/workspaces/prod')).toEqual({ name: 'Live' });
  });

  it('REQ-730: archive asks first; restore does not', async () => {
    const user = userEvent.setup();
    const view = open({
      'POST /orgs/acme/workspaces/prod/archive': () => new Response(null, { status: 204 }),
      'POST /orgs/acme/workspaces/old/unarchive': () => new Response(null, { status: 204 }),
    });
    await user.click(await screen.findByRole('button', { name: /Archive\s*Production/ }));
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(dialog.getByText(/triggers stop/)).toBeInTheDocument();
    expect(view.calls.some((c) => c.path.endsWith('/archive'))).toBe(false);
    await user.click(dialog.getByRole('button', { name: 'Archive workspace' }));
    expect(await screen.findByText('Workspace updated.')).toBeInTheDocument();
    expect(view.calls.some((c) => c.path === '/orgs/acme/workspaces/prod/archive')).toBe(true);
    await user.click(screen.getByRole('button', { name: /Restore\s*Old/ }));
    await screen.findByText('Workspace updated.');
    expect(view.calls.some((c) => c.path === '/orgs/acme/workspaces/old/unarchive')).toBe(true);
  });

  it('REQ-730: a member sees why; an older api says organizations are needed', async () => {
    const view = open({
      'GET /orgs/acme/workspaces': () => apiError(403, 'forbidden', 'Owner or admin required'),
    });
    expect(await screen.findByText(/Only organization owners and admins/)).toBeInTheDocument();
    view.unmount();
    renderSignedIn({
      hash: '#/settings/admin/workspaces',
      routes: { 'GET /ops/flags': projectsOn },
    });
    expect(await screen.findByText(/needs a Relay version with organizations/)).toBeInTheDocument();
  });
});
