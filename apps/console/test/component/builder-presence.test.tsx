// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { json, type Recorded, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';
import { initialsOf } from '../../src/builder/presence-bar.js';

const WF = 'wf_support_triage';
const EXPIRES = '2026-12-08T10:00:30.000Z';
const flag = (name: string, value: boolean) => ({
  name,
  value,
  source: 'env',
  graded: 'forced_off',
  description: name,
});

const ME = { label: 'george@example.com', editing: false, you: true };
const ANA = { label: 'ana.lee@example.com', editing: true, you: false };
const BO = { label: 'API key deploy-bot', editing: false, you: false };

const answer = (over: Record<string, unknown> = {}) => ({
  viewers: [ANA, BO, ME],
  lock: { label: ANA.label, yours: false, expires_at: EXPIRES },
  taken_from_you: false,
  heartbeat_seconds: 10,
  ...over,
});

async function openBuilder(options: { on?: boolean; routes?: Record<string, Responder> } = {}) {
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      'GET /ops/flags': () =>
        json(200, {
          profile: 'production',
          flags: [flag('RELAY_BUILDER_PRESENCE', options.on ?? true)],
        }),
      [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)),
      'GET /catalog': () => json(200, { nodes: [] }),
      [`PUT /workflows/${WF}/builder/presence`]: () => json(200, answer()),
      [`PUT /workflows/${WF}/builder/lock`]: () => json(200, answer()),
      [`DELETE /workflows/${WF}/builder/presence`]: () => new Response(null, { status: 204 }),
      ...options.routes,
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  return { ...view, user: userEvent.setup() };
}

const sent = (calls: Recorded[], method: string, tail: string) =>
  calls.filter((c) => c.method === method && c.path.endsWith(tail));

describe('builder presence and soft lock (REQ-330)', () => {
  it('REQ-330: shows who else has the builder open, marks the editor, and leaves the caller out', async () => {
    await openBuilder();
    const list = await screen.findByRole('list', { name: 'Also here:' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual([
      'ALana.lee@example.com (editing)',
      'DBAPI key deploy-bot',
    ]);
    expect(within(list).queryByText(/george@example\.com/)).not.toBeInTheDocument();
  });

  it('REQ-330: warns while someone else holds the lock, and Take over editing claims it', async () => {
    let took = false;
    const { user, calls } = await openBuilder({
      routes: {
        [`PUT /workflows/${WF}/builder/lock`]: (c) => {
          took = c.body?.includes('"take_over":true') === true;
          return json(
            200,
            answer({
              viewers: [{ ...ANA, editing: false }, BO, { ...ME, editing: true }],
              lock: { label: ME.label, yours: true, expires_at: EXPIRES },
            }),
          );
        },
      },
    });
    expect(
      await screen.findByText(
        'ana.lee@example.com is editing this workflow. Changes you make now may overwrite theirs.',
      ),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Take over editing' }));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Take over editing' })).not.toBeInTheDocument();
    });
    expect(took).toBe(true);
    expect(sent(calls, 'PUT', '/builder/lock')).toHaveLength(1);
  });

  it('REQ-330: an edit claims the lock at once, without taking it over', async () => {
    const { user, calls } = await openBuilder({
      routes: {
        [`PUT /workflows/${WF}/builder/presence`]: () =>
          json(200, answer({ viewers: [ME], lock: null })),
      },
    });
    await screen.findByRole('toolbar', { name: 'Edit' });
    await waitFor(() => {
      expect(sent(calls, 'PUT', '/builder/presence')).toHaveLength(1);
    });
    const pane = screen.getByRole('region', { name: 'Steps' });
    const row = [...pane.querySelectorAll<HTMLElement>('[data-step-row]')].find((b) =>
      within(b).queryByText('notify_customer', { selector: 'code' }),
    );
    row?.focus();
    await user.keyboard('{Enter}{Delete}');
    await waitFor(() => {
      expect(sent(calls, 'PUT', '/builder/lock')).toHaveLength(1);
    });
    expect(sent(calls, 'PUT', '/builder/lock')[0]?.body).toBe('{}');
  });

  it('REQ-330: says who took the lock over until the caller takes it back', async () => {
    let beats = 0;
    const { user } = await openBuilder({
      routes: {
        [`PUT /workflows/${WF}/builder/presence`]: () => {
          beats += 1;
          return json(200, answer({ taken_from_you: beats === 1 }));
        },
        [`PUT /workflows/${WF}/builder/lock`]: () =>
          json(200, answer({ lock: { label: ME.label, yours: true, expires_at: EXPIRES } })),
      },
    });
    const notice =
      'ana.lee@example.com took over editing. Your changes still save, but they may overwrite theirs.';
    expect(await screen.findByText(notice)).toBeInTheDocument();
    // Taking it back ends the notice.
    await user.click(screen.getByRole('button', { name: 'Take over editing' }));
    await waitFor(() => {
      expect(screen.queryByText(notice)).not.toBeInTheDocument();
    });
  });

  it('REQ-330: leaving the builder tells the api, and nothing is sent with the flag off', async () => {
    const { calls, unmount } = await openBuilder();
    await screen.findByRole('list', { name: 'Also here:' });
    unmount();
    await waitFor(() => {
      expect(sent(calls, 'DELETE', '/builder/presence')).toHaveLength(1);
    });

    const off = await openBuilder({ on: false });
    await screen.findByRole('toolbar', { name: 'Edit' });
    expect(off.calls.filter((c) => c.path.includes('/builder/'))).toEqual([]);
    expect(screen.queryByText('Also here:')).not.toBeInTheDocument();
  });

  it('REQ-330: avatars take two letters from an email or a key name', () => {
    expect(initialsOf('ana.lee@example.com')).toBe('AL');
    expect(initialsOf('george@example.com')).toBe('GE');
    expect(initialsOf('API key deploy-bot')).toBe('DB');
    expect(initialsOf('Demo token')).toBe('DT');
  });

  it('REQ-330: the presence bar and lock warning have no axe violations', async () => {
    const { container } = await openBuilder();
    await screen.findByText(/is editing this workflow/);
    expect(await axeViolations(container)).toEqual([]);
  });
});
