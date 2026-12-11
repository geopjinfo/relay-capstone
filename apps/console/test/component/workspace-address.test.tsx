// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MyOrgs } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { json, type Responder } from '../support/fake-api.js';
import { pageHeading, renderSignedIn } from '../support/render.js';

const MY_ORGS: MyOrgs = {
  orgs: [
    {
      id: 'org_1',
      slug: 'acme',
      name: 'Acme',
      role: 'admin',
      personal: false,
      workspaces: [
        { id: 'ws_1', slug: 'prod', name: 'Production', role: 'editor', archived: false },
        { id: 'ws_2', slug: 'staging', name: 'Staging', role: 'editor', archived: false },
        { id: 'ws_3', slug: 'old', name: 'Old', role: 'editor', archived: true },
      ],
    },
    {
      id: 'org_2',
      slug: 'ada',
      name: 'Ada',
      role: 'owner',
      personal: true,
      workspaces: [{ id: 'ws_9', slug: 'main', name: 'Main', role: 'owner', archived: false }],
    },
  ],
  last_used: { org_id: 'org_1', workspace_id: 'ws_1' },
  can_create_org: true,
};

const multiTenant = () =>
  json(200, {
    profile: 'production',
    flags: [
      {
        name: 'RELAY_TENANCY',
        value: true,
        source: 'env',
        graded: 'forced_off',
        description: 'Multi-tenant mode',
      },
    ],
  });

function open(hash = '#/', routes: Record<string, Responder> = {}) {
  return renderSignedIn({
    hash,
    routes: { 'GET /ops/flags': multiTenant, 'GET /me/orgs': () => json(200, MY_ORGS), ...routes },
  });
}

function workspaceSearch(): string | null {
  const query = window.location.hash.split('?', 2)[1] ?? '';
  return new URLSearchParams(query).get('in');
}

const switcher = (name: RegExp) => screen.findByRole('combobox', { name }, { timeout: 3_000 });

describe('workspace addresses (REQ-731)', () => {
  it('REQ-731: in multi mode the address names the current workspace and links keep it', async () => {
    const user = userEvent.setup();
    open();
    expect(await switcher(/Acme \/ Production/)).toBeInTheDocument();
    await waitFor(() => {
      expect(workspaceSearch()).toBe('acme/prod');
    });

    await user.click(screen.getByRole('link', { name: 'Runs' }));
    await pageHeading('Runs');
    expect(window.location.hash.startsWith('#/runs?')).toBe(true);
    expect(workspaceSearch()).toBe('acme/prod');
  });

  it('REQ-731: a switcher pick replaces in= with the new workspace', async () => {
    const user = userEvent.setup();
    open('#/runs?status=failed');
    await user.click(await switcher(/Acme \/ Production/));
    const entries = window.history.length;
    await user.click(await screen.findByRole('option', { name: /Staging/ }));
    expect(await switcher(/Acme \/ Staging/)).toBeInTheDocument();
    await waitFor(() => {
      expect(workspaceSearch()).toBe('acme/staging');
    });
    // The pick opens the overview (one entry); writing the address adds none of its own.
    expect(window.history.length).toBe(entries + 1);
    expect(window.location.hash).toMatch(/[?&]in=acme\/staging(&|$)/);
  });

  it('REQ-731: opening a reachable workspace link asks and Switch stays on the page', async () => {
    const user = userEvent.setup();
    window.sessionStorage.setItem('relay.workspace', 'ws_1');
    open('#/runs?in=acme/staging');
    await pageHeading('Runs');

    const dialog = await screen.findByRole('alertdialog', { name: 'Open this workspace?' });
    expect(dialog).toHaveTextContent("This link is for Staging in Acme. You're in Production.");
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: 'Switch' })).toHaveFocus();
    });
    await user.click(within(dialog).getByRole('button', { name: 'Switch' }));

    expect(await switcher(/Acme \/ Staging/)).toBeInTheDocument();
    expect(window.sessionStorage.getItem('relay.workspace')).toBe('ws_2');
    expect(window.location.hash.startsWith('#/runs?')).toBe(true);
    expect(workspaceSearch()).toBe('acme/staging');
  });

  it('REQ-731: a workspace link opened in a tab already in use asks too', async () => {
    window.sessionStorage.setItem('relay.workspace', 'ws_1');
    open('#/runs');
    expect(await switcher(/Acme \/ Production/)).toBeInTheDocument();
    await waitFor(() => {
      expect(workspaceSearch()).toBe('acme/prod');
    });

    window.location.hash = '#/runs?in=acme/staging';
    const dialog = await screen.findByRole('alertdialog', { name: 'Open this workspace?' });
    expect(dialog).toHaveTextContent("This link is for Staging in Acme. You're in Production.");
    expect(workspaceSearch()).toBe('acme/staging');
  });

  it('REQ-731: Stay here keeps the workspace and rewrites in=', async () => {
    const user = userEvent.setup();
    window.sessionStorage.setItem('relay.workspace', 'ws_1');
    open('#/runs?in=acme/staging');
    const heading = await pageHeading('Runs');
    const dialog = await screen.findByRole('alertdialog', { name: 'Open this workspace?' });
    await user.click(within(dialog).getByRole('button', { name: 'Stay here' }));

    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    });
    expect(window.sessionStorage.getItem('relay.workspace')).toBe('ws_1');
    expect(workspaceSearch()).toBe('acme/prod');
    await waitFor(() => {
      expect(heading).toHaveFocus();
    });
  });

  it('REQ-731: an unreachable or archived workspace offers only Stay here', async () => {
    const user = userEvent.setup();
    window.sessionStorage.setItem('relay.workspace', 'ws_1');
    open('#/runs?in=acme/old');

    const dialog = await screen.findByRole('alertdialog', { name: 'Open this workspace?' });
    expect(dialog).toHaveTextContent("You don't have access to that workspace");
    expect(within(dialog).queryByRole('button', { name: 'Switch' })).toBeNull();
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    });
    expect(window.sessionStorage.getItem('relay.workspace')).toBe('ws_1');
    expect(workspaceSearch()).toBe('acme/prod');
  });

  it.each(['nope/nothing', 'acme/prod/extra', 'acme'])(
    'REQ-731: a link to %s, which names no workspace, offers only Stay here',
    async (address) => {
      window.sessionStorage.setItem('relay.workspace', 'ws_1');
      open(`#/runs?in=${address}`);
      const dialog = await screen.findByRole('alertdialog', { name: 'Open this workspace?' });
      expect(dialog).toHaveTextContent("You don't have access to that workspace");
      expect(within(dialog).queryByRole('button', { name: 'Switch' })).toBeNull();
    },
  );

  it('REQ-731: the same link opened again after Stay here asks again', async () => {
    const user = userEvent.setup();
    window.sessionStorage.setItem('relay.workspace', 'ws_1');
    open('#/runs?in=acme/staging');
    const first = await screen.findByRole('alertdialog', { name: 'Open this workspace?' });
    await user.click(within(first).getByRole('button', { name: 'Stay here' }));
    await waitFor(() => {
      expect(workspaceSearch()).toBe('acme/prod');
    });

    window.location.hash = '#/workflows?in=acme/staging';
    expect(
      await screen.findByRole('alertdialog', { name: 'Open this workspace?' }),
    ).toBeInTheDocument();
  });

  it('REQ-731: a tab with nothing picked adopts a reachable in= without the dialog', async () => {
    const view = open('#/runs?in=acme/staging');
    expect(await switcher(/Acme \/ Staging/)).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(window.sessionStorage.getItem('relay.workspace')).toBe('ws_2');
    });
    await waitFor(() => {
      expect(view.calls.findLast((c) => c.path === '/runs')?.headers.get('x-relay-workspace')).toBe(
        'ws_2',
      );
    });
  });

  it('REQ-731: single mode never adds in= and ignores one', async () => {
    const view = renderSignedIn({ hash: '#/runs?in=acme/staging' });
    await pageHeading('Runs');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: /Organization and workspace/ })).toBeNull();
    expect(view.calls.some((c) => c.path === '/me/orgs')).toBe(false);
    expect(workspaceSearch()).toBe('acme/staging');
  });
});
