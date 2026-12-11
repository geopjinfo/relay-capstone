// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MyOrgs } from '@relay/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { pageHeading, renderSignedIn } from '../support/render.js';
import { currentSpace } from '../../src/hooks/use-org-settings.js';
import { clearFreshSignIn, markFreshSignIn } from '../../src/app/fresh-sign-in.js';
import { cacheWorkspace } from '../../src/app/query-client.js';

afterEach(() => {
  clearFreshSignIn();
  vi.useRealTimers();
});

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

function open(routes: Record<string, Responder> = {}) {
  return renderSignedIn({
    hash: '#/',
    routes: { 'GET /ops/flags': multiTenant, 'GET /me/orgs': () => json(200, MY_ORGS), ...routes },
  });
}

// A closing dialog or menu keeps the page inert for its exit animation, which can outlast
// findByRole's default second on a busy run.
const switcher = (name: RegExp) => screen.findByRole('combobox', { name }, { timeout: 3_000 });
const workspaceOf = (calls: Recorded[], path: string): string | null =>
  calls.findLast((c) => c.path === path)?.headers.get('x-relay-workspace') ?? null;

describe('v3 org and workspace switcher (REQ-731)', () => {
  it('REQ-731: shows the last used workspace and lists active workspaces by org', async () => {
    const user = userEvent.setup();
    open();
    await pageHeading(/./);
    const trigger = await switcher(/Organization and workspace:\s*Acme \/ Production/);
    expect(await axeViolations(document.body)).toEqual([]);
    await user.click(trigger);
    const popup = await screen.findByRole('listbox');
    const list = within(popup);
    expect(list.getByRole('option', { name: /Production/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(list.getByRole('option', { name: /Staging/ })).toHaveAttribute('aria-selected', 'false');
    expect(list.getByRole('option', { name: /Old \(archived\)/ })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(list.getByText('Ada (personal)')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New workspace in Acme' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New organization' })).toBeInTheDocument();
  });

  it('REQ-731: typing filters workspaces by workspace or org name', async () => {
    const user = userEvent.setup();
    open();
    await pageHeading(/./);
    await user.click(await switcher(/Acme \/ Production/));
    const input = await screen.findByRole('combobox', { name: 'Find a workspace' });
    await user.type(input, 'stag');
    expect(screen.getByRole('option', { name: /Staging/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Production/ })).not.toBeInTheDocument();

    await user.clear(input);
    await user.type(input, 'ada');
    expect(screen.getByRole('option', { name: /Main/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Production/ })).not.toBeInTheDocument();

    await user.clear(input);
    await user.type(input, 'acme');
    expect(screen.getByRole('option', { name: /Production/ })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /Staging/ })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /Old \(archived\)/ })).toBeInTheDocument();
  });

  it("REQ-731: archived workspaces are shown greyed and can't be picked", async () => {
    const user = userEvent.setup();
    open();
    await pageHeading(/./);
    const trigger = await switcher(/Acme \/ Production/);
    await user.click(trigger);
    const old = await screen.findByRole('option', { name: /Old \(archived\)/ });
    expect(old).toHaveAttribute('aria-disabled', 'true');
    expect(old).toHaveAttribute('data-disabled');
    await user.click(old);
    expect(await switcher(/Acme \/ Production/)).toBeInTheDocument();
    expect(window.sessionStorage.getItem('relay.workspace')).toBe('ws_1');
  });

  it('REQ-731: orgs keep the order the api sends, last used first, not sorted by name', async () => {
    const user = userEvent.setup();
    const reversed: MyOrgs = { ...MY_ORGS, orgs: [...MY_ORGS.orgs].reverse() };
    open({ 'GET /me/orgs': () => json(200, reversed) });
    await pageHeading(/./);
    await user.click(await switcher(/Acme \/ Production/));
    const listbox = await screen.findByRole('listbox');
    const labels = within(listbox)
      .getAllByRole('group')
      .map((group) => group.getAttribute('aria-labelledby'))
      .map((id) => (id === null ? '' : (document.getElementById(id)?.textContent ?? '')));
    expect(labels).toEqual(['Ada (personal)', 'Acme']);
  });

  it('REQ-731: the create entries are reached with Tab and open their dialog after the list closes', async () => {
    const user = userEvent.setup();
    open();
    await pageHeading(/./);
    await user.click(await switcher(/Acme \/ Production/));
    const search = await screen.findByRole('combobox', { name: 'Find a workspace' });
    await waitFor(() => {
      expect(search).toHaveFocus();
    });
    await user.tab();
    expect(screen.getByRole('button', { name: 'New workspace in Acme' })).toHaveFocus();
    await user.keyboard('{Enter}');
    const dialog = await screen.findByRole('alertdialog', {}, { timeout: 3_000 });
    await waitFor(() => {
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(dialog.contains(document.activeElement)).toBe(true);
    });
  });

  it('REQ-730: a taken org slug offers the next one in one click', async () => {
    const user = userEvent.setup();
    open({
      'GET /slugs/check?kind=org&slug=globex': () =>
        json(200, { slug: 'globex', available: false, reason: 'taken' }),
      'GET /slugs/check?kind=org&slug=globex-2': () =>
        json(200, { slug: 'globex-2', available: true, reason: null }),
    });
    await pageHeading(/./);
    await user.click(await switcher(/Acme \/ Production/));
    await user.click(await screen.findByRole('button', { name: 'New organization' }));
    const dialog = within(
      await screen.findByRole('alertdialog', { name: 'New organization' }, { timeout: 3_000 }),
    );
    await user.type(dialog.getByLabelText('Name'), 'Globex');
    expect(await dialog.findByText('Already taken. Try another.')).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Use globex-2' }));
    expect(dialog.getByLabelText('Address')).toHaveValue('globex-2');
    expect(await dialog.findByText('Available.')).toBeInTheDocument();
  });

  it('REQ-731: arrow keys and Enter switch; Esc closes and returns focus to the button', async () => {
    const user = userEvent.setup();
    open();
    await pageHeading(/./);
    await user.click(await switcher(/Acme \/ Production/));
    const input = await screen.findByRole('combobox', { name: 'Find a workspace' });
    await user.type(input, 'ada');
    await user.keyboard('{ArrowDown}{Enter}');
    const moved = await switcher(/Ada \/ Main/);

    await user.click(moved);
    const search = await screen.findByRole('combobox', { name: 'Find a workspace' });
    await waitFor(() => {
      expect(search).toHaveFocus();
    });
    await user.keyboard('{Escape}');
    await waitFor(
      () => {
        expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      },
      { timeout: 3_000 },
    );
    await waitFor(() => {
      expect(moved).toHaveFocus();
    });
  });

  it('REQ-731: no match says so', async () => {
    const user = userEvent.setup();
    open();
    await pageHeading(/./);
    await user.click(await switcher(/Acme \/ Production/));
    await user.type(await screen.findByRole('combobox', { name: 'Find a workspace' }), 'nomatch');
    expect(await screen.findByText('No workspace matches.')).toBeInTheDocument();
    expect(screen.queryByRole('option')).not.toBeInTheDocument();
  });

  it('REQ-731: picking a workspace sends it on every later call and reloads the pages', async () => {
    const user = userEvent.setup();
    const view = open();
    await pageHeading(/./);
    expect(workspaceOf(view.calls, '/runs')).toBeNull();
    await user.click(await switcher(/Acme \/ Production/));
    await user.click(await screen.findByRole('option', { name: /Main/ }));
    expect(await switcher(/Ada \/ Main/)).toBeInTheDocument();
    await waitFor(() => {
      expect(workspaceOf(view.calls, '/runs')).toBe('ws_9');
    });
    expect(window.sessionStorage.getItem('relay.workspace')).toBe('ws_9');
  });

  it('REQ-731: after a provider sign-in, someone in two orgs picks one, last used marked and picked', async () => {
    const user = userEvent.setup();
    markFreshSignIn(true);
    const view = open();
    const dialog = await screen.findByRole('alertdialog', { name: 'Choose an organization' });
    const acme = within(dialog).getByRole('radio', { name: /Acme/ });
    expect(acme).toBeChecked();
    expect(within(dialog).getByText('Last used')).toBeInTheDocument();
    // The modal hides the page behind it, so the check covers the dialog itself.
    expect(await axeViolations(dialog)).toEqual([]);
    // Asked once: the mark is spent as soon as the question is up.
    expect(window.sessionStorage.getItem('relay.fresh-sign-in')).toBeNull();
    await user.click(within(dialog).getByRole('radio', { name: /Ada \(personal\)/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Open' }));
    const moved = await switcher(/Ada \/ Main/);
    await waitFor(() => {
      expect(moved).toHaveFocus();
    });
    await waitFor(() => {
      expect(workspaceOf(view.calls, '/runs')).toBe('ws_9');
    });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('REQ-731: a pick from the org picker still focuses the menu when the re-read is slow', async () => {
    const user = userEvent.setup();
    markFreshSignIn(true);
    let picked = false;
    let held = 0;
    let release = (): void => undefined;
    const reread = new Promise<void>((resolve) => {
      release = resolve;
    });
    open({
      'GET /me/orgs': async () => {
        if (picked) {
          held += 1;
          await reread;
        }
        return json(200, MY_ORGS);
      },
    });
    const dialog = await screen.findByRole('alertdialog', { name: 'Choose an organization' });
    await user.click(within(dialog).getByRole('radio', { name: /Ada \(personal\)/ }));
    picked = true;
    await user.click(within(dialog).getByRole('button', { name: 'Open' }));
    await waitFor(() => {
      expect(held).toBeGreaterThan(0);
    });
    // A busy run can take seconds to re-read the list; the hand-over must not run out meanwhile.
    vi.setSystemTime(Date.now() + 10_000);
    release();
    const moved = await switcher(/Ada \/ Main/);
    await waitFor(() => {
      expect(moved).toHaveFocus();
    });
  });

  it('REQ-731: keeping the last used org, or cancelling, stays where the console opened', async () => {
    const user = userEvent.setup();
    markFreshSignIn();
    const view = open();
    const dialog = await screen.findByRole('alertdialog', { name: 'Choose an organization' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    // The picker had no button behind it, so focus lands on the menu that does its job later.
    const trigger = await switcher(/Acme \/ Production/);
    await waitFor(() => {
      expect(trigger).toHaveFocus();
    });
    expect(workspaceOf(view.calls, '/runs')).toBeNull();
  });

  it('REQ-731: someone in one org, or not just signed in, is never asked', async () => {
    markFreshSignIn();
    open({ 'GET /me/orgs': () => json(200, { ...MY_ORGS, orgs: MY_ORGS.orgs.slice(0, 1) }) });
    await pageHeading(/./);
    expect(await switcher(/Acme \/ Production/)).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('REQ-731: someone in two orgs who did not just sign in is not asked', async () => {
    open();
    await pageHeading(/./);
    expect(await switcher(/Acme \/ Production/)).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('REQ-731: Open on the org already shown keeps it and still places focus', async () => {
    const user = userEvent.setup();
    markFreshSignIn();
    const view = open();
    const dialog = await screen.findByRole('alertdialog', { name: 'Choose an organization' });
    // Enter before the dialog has taken focus goes to the page behind it on a busy run.
    await waitFor(() => {
      expect(dialog.contains(document.activeElement)).toBe(true);
    });
    await user.keyboard('{Enter}');
    // Dialogs fade out on close and the trigger is inert until this one has left.
    await waitFor(
      () => {
        expect(dialog).not.toBeInTheDocument();
      },
      { timeout: 3_000 },
    );
    const trigger = await switcher(/Acme \/ Production/);
    await waitFor(() => {
      expect(trigger).toHaveFocus();
    });
    expect(workspaceOf(view.calls, '/runs')).toBeNull();
  });

  it('REQ-731: creates a workspace from the menu and moves into it', async () => {
    const user = userEvent.setup();
    let made = false;
    const withEurope: MyOrgs = {
      ...MY_ORGS,
      orgs: MY_ORGS.orgs.map((o) =>
        o.id === 'org_1'
          ? {
              ...o,
              workspaces: [
                ...o.workspaces,
                { id: 'ws_5', slug: 'europe', name: 'Europe', role: 'admin', archived: false },
              ],
            }
          : o,
      ),
    };
    const view = open({
      'GET /me/orgs': () => json(200, made ? withEurope : MY_ORGS),
      'GET /slugs/check?kind=workspace&slug=europe&org=acme': () =>
        json(200, { slug: 'europe', available: true, reason: null }),
      'POST /orgs/acme/workspaces': () => {
        made = true;
        return json(201, {
          id: 'ws_5',
          slug: 'europe',
          name: 'Europe',
          members: 1,
          runs_this_period: 0,
          archived: false,
          created_at: '2026-12-09T10:00:00.000Z',
        });
      },
    });
    await user.click(await switcher(/Acme \/ Production/));
    await user.click(await screen.findByRole('button', { name: 'New workspace in Acme' }));
    const dialog = within(await screen.findByRole('alertdialog', { name: 'New workspace' }));
    await user.type(dialog.getByLabelText('Name'), 'Europe');
    expect(await dialog.findByText('Available.')).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Create workspace' }));
    await waitFor(() => {
      expect(window.sessionStorage.getItem('relay.workspace')).toBe('ws_5');
    });
    expect(view.calls.some((c) => c.method === 'POST' && c.path === '/orgs/acme/workspaces')).toBe(
      true,
    );
  });

  it('REQ-731: signing out forgets the picked workspace', async () => {
    const user = userEvent.setup();
    open({ 'POST /auth/logout': () => new Response(null, { status: 204 }) });
    await pageHeading(/./);
    await user.click(await switcher(/Acme \/ Production/));
    await user.click(await screen.findByRole('option', { name: /Staging/ }));
    await waitFor(() => {
      expect(window.sessionStorage.getItem('relay.workspace')).toBe('ws_2');
    });
    await user.click(screen.getByRole('button', { name: 'Ops' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
    await screen.findByRole('button', { name: /Sign in/ });
    expect(window.sessionStorage.getItem('relay.workspace')).toBeNull();
  });

  it('REQ-731: a tab with no pick is pinned to the workspace it shows', async () => {
    const view = open();
    expect(await switcher(/Acme \/ Production/)).toBeInTheDocument();
    // Another tab's switch moves the api's last used workspace; this tab stays where it is.
    await waitFor(() => {
      expect(window.sessionStorage.getItem('relay.workspace')).toBe('ws_1');
    });
    const user = userEvent.setup();
    const before = view.calls.length;
    await user.click(await switcher(/Acme \/ Production/));
    // Escape before the popup has opened and taken focus would be lost on a busy run.
    await waitFor(() => {
      expect(screen.getByRole('combobox', { name: 'Find a workspace' })).toHaveFocus();
    });
    await user.keyboard('{Escape}');
    // The popup's exit animation can outlast waitFor's default second when the suite is busy.
    await waitFor(
      () => {
        expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      },
      { timeout: 3_000 },
    );
    // The last used one was already served, so pinning it doesn't re-read the pages.
    expect(view.calls.slice(before).filter((c) => c.path === '/runs')).toEqual([]);
  });

  it('REQ-731: switching workspace reconnects the run event stream with the new one', async () => {
    const opened: (string | null)[] = [];
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        request: (_name: string, options: LockOptions, hold: () => Promise<void>) =>
          Promise.resolve().then(() => {
            options.signal?.throwIfAborted();
            return hold();
          }),
      },
    });
    try {
      const view = open({
        'GET /events': (call) => {
          opened.push(call.headers.get('x-relay-workspace'));
          return new Response(new ReadableStream(), {
            headers: { 'content-type': 'text/event-stream' },
          });
        },
      });
      const user = userEvent.setup();
      await pageHeading(/./);
      await waitFor(() => {
        expect(opened.at(-1)).toBe('ws_1');
      });
      await user.click(await switcher(/Acme \/ Production/));
      await user.click(await screen.findByRole('option', { name: /Main/ }));
      await waitFor(() => {
        expect(opened.at(-1)).toBe('ws_9');
      });
      const streams = view.calls.filter((c) => c.path === '/events');
      expect(streams.at(-2)?.signal?.aborted).toBe(true);
    } finally {
      Reflect.deleteProperty(navigator, 'locks');
    }
  });

  it('REQ-731: a picked workspace that is archived or gone stops going out', async () => {
    window.sessionStorage.setItem('relay.workspace', 'ws_3');
    const view = open();
    expect(await switcher(/Acme \/ Production/)).toBeInTheDocument();
    // Replaced by the workspace the menu shows, and the pages are read again with it.
    await waitFor(() => {
      expect(window.sessionStorage.getItem('relay.workspace')).toBe('ws_1');
    });
    await waitFor(() => {
      const runs = view.calls.filter((c) => c.path === '/runs');
      expect(runs.length).toBeGreaterThan(1);
      expect(workspaceOf(view.calls, '/runs')).toBe('ws_1');
    });
  });

  it('REQ-731: a refused create shows in its dialog; a list that lags says the org was made', async () => {
    const user = userEvent.setup();
    let orgReads = 0;
    open({
      'GET /me/orgs': () => {
        orgReads += 1;
        return json(200, MY_ORGS);
      },
      'GET /slugs/check?kind=workspace&slug=europe&org=acme': () =>
        json(200, { slug: 'europe', available: true, reason: null }),
      'POST /orgs/acme/workspaces': () => apiError(409, 'conflict', 'That address was just taken'),
      'GET /slugs/check?kind=org&slug=globex': () =>
        json(200, { slug: 'globex', available: true, reason: null }),
      'POST /orgs': () => new Response(null, { status: 201 }),
    });
    await user.click(await switcher(/Acme \/ Production/));
    await user.click(await screen.findByRole('button', { name: 'New workspace in Acme' }));
    const dialog = within(await screen.findByRole('alertdialog', { name: 'New workspace' }));
    await user.type(dialog.getByLabelText('Name'), 'Europe');
    expect(await dialog.findByText('Available.')).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: 'Create workspace' }));
    expect(await dialog.findByRole('alert')).toHaveTextContent('That address was just taken');
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));

    const readsBefore = orgReads;
    await user.click(await switcher(/Acme \/ Production/));
    await user.click(await screen.findByRole('button', { name: 'New organization' }));
    const org = within(await screen.findByRole('alertdialog', { name: 'New organization' }));
    expect(org.queryByRole('alert')).toBeNull();
    await user.type(org.getByLabelText('Name'), 'Globex');
    expect(await org.findByText('Available.')).toBeInTheDocument();
    await user.click(org.getByRole('button', { name: 'Create organization' }));
    expect((await screen.findAllByText('Globex was created'))[0]).toBeInTheDocument();
    expect(orgReads).toBeGreaterThan(readsBefore);
  });

  it('REQ-731: hidden, and never asked for, outside multi-tenant mode or without organizations', async () => {
    const single = renderSignedIn({
      hash: '#/',
      routes: { 'GET /me/orgs': () => json(200, MY_ORGS) },
    });
    await pageHeading(/./);
    expect(screen.queryByRole('combobox', { name: /Organization and workspace/ })).toBeNull();
    expect(single.calls.some((c) => c.path === '/me/orgs')).toBe(false);
    single.unmount();
    renderSignedIn({ hash: '#/', routes: { 'GET /ops/flags': multiTenant } });
    await pageHeading(/./);
    expect(screen.queryByRole('combobox', { name: /Organization and workspace/ })).toBeNull();
  });

  it('REQ-731: a picked workspace wins, then last used, and archived ones never count', () => {
    expect(currentSpace(MY_ORGS, 'ws_9')?.workspace?.name).toBe('Main');
    expect(currentSpace(MY_ORGS, 'ws_3')?.workspace?.name).toBe('Production');
    expect(currentSpace(MY_ORGS, 'gone')?.org.slug).toBe('acme');
    expect(currentSpace({ ...MY_ORGS, last_used: null })?.workspace?.name).toBe('Production');
    expect(currentSpace({ ...MY_ORGS, orgs: [] })).toBeNull();
  });
});

describe('console tenancy (REQ-718)', () => {
  it('REQ-718: after a switch every call carries the new workspace, and none goes out under the old one', async () => {
    const user = userEvent.setup();
    const view = open();
    await pageHeading(/./);
    await user.click(await switcher(/Acme \/ Production/));
    await user.click(await screen.findByRole('option', { name: /Main/ }));
    await waitFor(() => {
      expect(workspaceOf(view.calls, '/runs')).toBe('ws_9');
    });
    expect(cacheWorkspace(view.queryClient)).toBe('ws_9');
    const first = view.calls.findIndex((c) => c.headers.get('x-relay-workspace') === 'ws_9');
    const after = view.calls.slice(first).map((c) => c.headers.get('x-relay-workspace'));
    expect(new Set(after)).toEqual(new Set(['ws_9']));
  });

  it('REQ-718: switching reconnects the run event stream under the new workspace', async () => {
    const opened: (string | null)[] = [];
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        request: (_name: string, options: LockOptions, hold: () => Promise<void>) =>
          Promise.resolve().then(() => {
            options.signal?.throwIfAborted();
            return hold();
          }),
      },
    });
    try {
      open({
        'GET /events': (call) => {
          opened.push(call.headers.get('x-relay-workspace'));
          return new Response(new ReadableStream(), {
            headers: { 'content-type': 'text/event-stream' },
          });
        },
      });
      const user = userEvent.setup();
      await pageHeading(/./);
      await waitFor(() => {
        expect(opened.at(-1)).toBe('ws_1');
      });
      await user.click(await switcher(/Acme \/ Production/));
      await user.click(await screen.findByRole('option', { name: /Staging/ }));
      await waitFor(() => {
        expect(opened.at(-1)).toBe('ws_2');
      });
    } finally {
      Reflect.deleteProperty(navigator, 'locks');
    }
  });

  it('REQ-718: signing out leaves the cache with no workspace and nothing read in one', async () => {
    const user = userEvent.setup();
    const view = open({ 'POST /auth/logout': () => new Response(null, { status: 204 }) });
    await pageHeading(/./);
    await user.click(await switcher(/Acme \/ Production/));
    await user.click(await screen.findByRole('option', { name: /Staging/ }));
    await waitFor(() => {
      expect(cacheWorkspace(view.queryClient)).toBe('ws_2');
    });
    await user.click(screen.getByRole('button', { name: 'Ops' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sign out' }));
    await screen.findByRole('button', { name: /Sign in/ });
    expect(cacheWorkspace(view.queryClient)).toBe('');
    const leftover = view.queryClient
      .getQueryCache()
      .getAll()
      .filter((q) => q.queryHash.includes('ws_2'));
    expect(leftover).toEqual([]);
  });

  it('REQ-718: a pick that is no longer usable moves the cache to the workspace shown', async () => {
    window.sessionStorage.setItem('relay.workspace', 'ws_3');
    const view = open();
    expect(cacheWorkspace(view.queryClient)).toBe('ws_3');
    expect(await switcher(/Acme \/ Production/)).toBeInTheDocument();
    await waitFor(() => {
      expect(cacheWorkspace(view.queryClient)).toBe('ws_1');
    });
  });

  it('REQ-718: outside multi-tenant mode a leftover pick is dropped and the cache follows', async () => {
    window.sessionStorage.setItem('relay.workspace', 'ws_9');
    const view = renderSignedIn({ hash: '#/' });
    expect(cacheWorkspace(view.queryClient)).toBe('ws_9');
    await pageHeading(/./);
    await waitFor(() => {
      expect(cacheWorkspace(view.queryClient)).toBe('');
    });
    expect(window.sessionStorage.getItem('relay.workspace')).toBeNull();
  });
});
