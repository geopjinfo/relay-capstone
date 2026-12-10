// @vitest-environment jsdom
import '../support/dom.js';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import type { MyOrgs, OrgUsage, OrgWorkspace } from '@relay/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { json, type Responder } from '../support/fake-api.js';
import { pageHeading, renderConsole, renderSignedIn } from '../support/render.js';
import type { Timing } from '../../src/motion/animate.js';

// Hoisted: the app shell imports the motion wrapper up front, before this file's body runs.
const { controls, animate } = vi.hoisted(() => {
  const controls = () => ({
    stop: vi.fn(),
    then: (done: () => void) => {
      done();
    },
  });
  const animate =
    vi.fn<
      (el: Element, frames: Record<string, unknown>, timing: Timing) => ReturnType<typeof controls>
    >(controls);
  return { controls, animate };
});
vi.mock('motion/mini', () => ({ animate }));
const play = vi.fn(controls);
vi.mock('motion/react-mini', () => ({
  useAnimate: () => [{ current: null, animations: [] }, play],
}));

const TOKEN = 'T'.repeat(43);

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
        { id: 'ws_2', slug: 'stage', name: 'Staging', role: 'admin', archived: false },
      ],
    },
  ],
  last_used: { org_id: 'org_1', workspace_id: 'ws_1' },
  can_create_org: true,
};
const USAGE: OrgUsage = {
  plan: 'team',
  period_start: '2026-12-01T00:00:00.000Z',
  period_end: '2027-01-01T00:00:00.000Z',
  counted_at: '2026-12-09T22:00:00.000Z',
  lines: [
    {
      metric: 'runs',
      used: 8_500,
      limit: 10_000,
      by_workspace: [
        { workspace_id: 'ws_1', used: 8_000 },
        { workspace_id: 'ws_2', used: 500 },
      ],
    },
    { metric: 'ai_spend_micros', used: 12_340_000, limit: 10_000_000, by_workspace: [] },
    { metric: 'members', used: 4, limit: null, by_workspace: [] },
  ],
};
const AT = '2026-12-16T10:00:00.000Z';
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

function openAccess(hash: string, routes: Record<string, Responder>) {
  window.location.hash = hash;
  return renderConsole({ hash, token: null, routes });
}

function openUsage() {
  return renderSignedIn({
    hash: '#/settings/admin/usage',
    routes: {
      'GET /me/orgs': () => json(200, MY_ORGS),
      'GET /orgs/acme/usage': () => json(200, USAGE),
    },
  });
}

function openWorkspaces(workspaces: () => OrgWorkspace[]) {
  return renderSignedIn({
    hash: '#/settings/admin/workspaces',
    routes: {
      'GET /me/orgs': () => json(200, MY_ORGS),
      'GET /orgs/acme/workspaces': () => json(200, { workspaces: workspaces() }),
    },
  });
}

beforeEach(() => {
  window.localStorage.setItem('relay.appearance.motion', 'full');
  document.documentElement.dataset.motion = 'full';
  animate.mockClear();
  play.mockClear();
});

afterEach(() => {
  window.localStorage.removeItem('relay.appearance.motion');
  delete document.documentElement.dataset.motion;
});

describe('v3 page motion', () => {
  it('REQ-721: a confirmed email draws its check, and nothing moves under Reduced motion', async () => {
    const first = openAccess(`#/verify?token=${TOKEN}`, {
      'POST /signup/verify': () => new Response(null, { status: 204 }),
    });
    expect(await screen.findByText('Your account is ready.')).toBeInTheDocument();
    await waitFor(() => {
      expect(animate).toHaveBeenCalledWith(
        expect.any(Element),
        { strokeDashoffset: [1, 0] },
        expect.objectContaining({ duration: 0.16 }),
      );
    });
    first.unmount();
    cleanup();
    animate.mockClear();

    window.localStorage.setItem('relay.appearance.motion', 'reduced');
    document.documentElement.dataset.motion = 'reduced';
    openAccess(`#/verify?token=${TOKEN}`, {
      'POST /signup/verify': () => new Response(null, { status: 204 }),
    });
    expect(await screen.findByText('Your account is ready.')).toBeInTheDocument();
    expect(animate).not.toHaveBeenCalled();
  });

  it('REQ-755: usage meters fill from zero once, and not under Reduced motion', async () => {
    const view = openUsage();
    const runs = within(await screen.findByRole('region', { name: 'Runs' }));
    expect(runs.getByRole('meter', { name: 'Runs used' })).toHaveClass('origin-left');
    await waitFor(() => {
      expect(animate.mock.calls.filter((call) => call[1].transform !== undefined)).toHaveLength(2);
    });
    expect(animate.mock.calls.map((call) => call[1])).toContainEqual({
      transform: ['scaleX(0)', 'scaleX(1)'],
    });
    const calls = animate.mock.calls.length;
    await act(async () => {
      await view.queryClient.refetchQueries({ type: 'active' });
    });
    expect(animate).toHaveBeenCalledTimes(calls);
    view.unmount();
    cleanup();
    animate.mockClear();

    window.localStorage.setItem('relay.appearance.motion', 'reduced');
    document.documentElement.dataset.motion = 'reduced';
    openUsage();
    expect(await screen.findByText('8,500 of 10,000')).toBeInTheDocument();
    expect(animate).not.toHaveBeenCalled();
  });

  it('REQ-730: workspace counts count up on first view only when motion runs', async () => {
    let rows = [PROD, OLD];
    let now = 0;
    const frames: FrameRequestCallback[] = [];
    const raf = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    const cancel = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);
    try {
      const view = openWorkspaces(() => rows);
      await pageHeading('Workspaces');
      await screen.findByRole('region', { name: 'Workspaces in this organization' });
      expect(document.querySelectorAll('[data-counting]')).toHaveLength(4);
      for (const timestamp of [0, 1_000]) {
        now = timestamp;
        const run = frames.splice(0);
        act(() => {
          for (const frame of run) frame(now);
        });
      }
      await waitFor(() => {
        expect(document.querySelector('[data-counting]')).toBeNull();
      });
      expect(screen.getAllByText('1,250')).toHaveLength(2);
      rows = [{ ...PROD, members: 5, runs_this_period: 1300 }, OLD];
      await act(async () => {
        await view.queryClient.refetchQueries({ type: 'active' });
      });
      await waitFor(() => {
        expect(screen.getByText('1,300')).toBeInTheDocument();
      });
      expect(document.querySelector('[data-counting]')).toBeNull();
      view.unmount();
      cleanup();

      window.localStorage.setItem('relay.appearance.motion', 'reduced');
      document.documentElement.dataset.motion = 'reduced';
      openWorkspaces(() => [PROD, OLD]);
      await pageHeading('Workspaces');
      await screen.findByRole('region', { name: 'Workspaces in this organization' });
      expect(screen.getAllByText('1,250')).toHaveLength(2);
      expect(document.querySelector('[data-counting]')).toBeNull();
    } finally {
      raf.mockRestore();
      cancel.mockRestore();
    }
  });
});
