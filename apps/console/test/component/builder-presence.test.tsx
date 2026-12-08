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
import { beatKind, EDITING_MS } from '../../src/builder/use-presence.js';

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

const rowsOf = () => [
  ...screen.getByRole('region', { name: 'Steps' }).querySelectorAll<HTMLElement>('[data-step-row]'),
];

async function deleteStep(user: ReturnType<typeof userEvent.setup>, id: string): Promise<void> {
  const before = rowsOf().length;
  rowsOf()
    .find((b) => within(b).queryByText(id, { selector: 'code' }))
    ?.focus();
  await user.keyboard('{Enter}{Delete}');
  await waitFor(() => {
    expect(rowsOf()).toHaveLength(before - 1);
  });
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
          const taking = c.body?.includes('"take_over":true') === true;
          took ||= taking;
          if (!taking) return json(200, answer());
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
    // The lock is soft: editing goes on while Ana holds it.
    await deleteStep(user, 'notify_customer');
    await user.click(screen.getByRole('button', { name: 'Take over editing' }));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Take over editing' })).not.toBeInTheDocument();
    });
    expect(took).toBe(true);
    expect(sent(calls, 'PUT', '/builder/lock').length).toBeGreaterThanOrEqual(2);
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
    await deleteStep(user, 'notify_customer');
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

  it('REQ-330: leaving the builder or closing the page tells the api', async () => {
    const { calls, unmount } = await openBuilder();
    await screen.findByRole('list', { name: 'Also here:' });
    window.dispatchEvent(new Event('pagehide'));
    await waitFor(() => {
      expect(sent(calls, 'DELETE', '/builder/presence')).toHaveLength(1);
    });
    unmount();
    await waitFor(() => {
      expect(sent(calls, 'DELETE', '/builder/presence')).toHaveLength(2);
    });
  });

  it('REQ-330: with the flag off the builder sends no presence call and shows nothing', async () => {
    const { calls } = await openBuilder({ on: false });
    await screen.findByRole('toolbar', { name: 'Edit' });
    expect(calls.filter((c) => c.path.includes('/builder/'))).toEqual([]);
    expect(screen.queryByText('Also here:')).not.toBeInTheDocument();
  });

  it('REQ-330: an api error hides the bar instead of showing stale avatars', async () => {
    let beats = 0;
    await openBuilder({
      routes: {
        [`PUT /workflows/${WF}/builder/presence`]: () => {
          beats += 1;
          return beats === 1
            ? json(200, answer({ heartbeat_seconds: 1 }))
            : json(500, { error: { code: 'internal', message: 'down' } });
        },
      },
    });
    await screen.findByRole('list', { name: 'Also here:' });
    await waitFor(
      () => {
        expect(screen.queryByText('Also here:')).not.toBeInTheDocument();
      },
      { timeout: 3_000 },
    );
    expect(screen.queryByText(/is editing this workflow/)).not.toBeInTheDocument();
  });

  it('REQ-330: beats every heartbeat_seconds the api names', async () => {
    const { calls } = await openBuilder({
      routes: {
        [`PUT /workflows/${WF}/builder/presence`]: () =>
          json(200, answer({ heartbeat_seconds: 1 })),
      },
    });
    await waitFor(
      () => {
        expect(sent(calls, 'PUT', '/builder/presence').length).toBeGreaterThanOrEqual(3);
      },
      { timeout: 4_000 },
    );
  });

  it('REQ-330: a beat extends the lock while the last edit is under 25 seconds old, then only heartbeats', () => {
    expect(beatKind(100_000, null, true, false)).toBe('presence');
    expect(beatKind(100_000, 100_000 - EDITING_MS + 1, true, false)).toBe('lock');
    expect(beatKind(100_000, 100_000 - EDITING_MS, true, false)).toBe('presence');
    expect(beatKind(100_000, null, true, true)).toBe('lock');
    // A viewer the api refused the lock to stays a viewer.
    expect(beatKind(100_000, 100_000, false, true)).toBe('presence');
  });

  it('REQ-330: an older heartbeat answering after a take-over does not bring the warning back', async () => {
    let beats = 0;
    let release: (r: Response) => void = () => undefined;
    const { user, calls } = await openBuilder({
      routes: {
        [`PUT /workflows/${WF}/builder/presence`]: () => {
          beats += 1;
          if (beats === 1) return json(200, answer({ heartbeat_seconds: 1 }));
          if (beats === 2) {
            return new Promise<Response>((resolve) => {
              release = resolve;
            });
          }
          return json(200, answer({ lock: { label: ME.label, yours: true, expires_at: EXPIRES } }));
        },
        [`PUT /workflows/${WF}/builder/lock`]: () =>
          json(200, answer({ lock: { label: ME.label, yours: true, expires_at: EXPIRES } })),
      },
    });
    await screen.findByText(/is editing this workflow/);
    await waitFor(
      () => {
        expect(sent(calls, 'PUT', '/builder/presence')).toHaveLength(2);
      },
      { timeout: 3_000 },
    );
    await user.click(screen.getByRole('button', { name: 'Take over editing' }));
    await waitFor(() => {
      expect(screen.queryByText(/is editing this workflow/)).not.toBeInTheDocument();
    });
    release(json(200, answer()));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(/is editing this workflow/)).not.toBeInTheDocument();
  });

  it('REQ-330: a viewer refused the lock keeps the bar, loses Take over editing, and only heartbeats', async () => {
    const { user, calls } = await openBuilder({
      routes: {
        [`PUT /workflows/${WF}/builder/presence`]: () =>
          json(200, answer({ heartbeat_seconds: 1 })),
        [`PUT /workflows/${WF}/builder/lock`]: () =>
          json(403, { error: { code: 'forbidden', message: 'no' } }),
      },
    });
    await screen.findByText(/is editing this workflow/);
    await deleteStep(user, 'notify_customer');
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Take over editing' })).not.toBeInTheDocument();
    });
    expect(screen.getByRole('list', { name: 'Also here:' })).toBeInTheDocument();
    const locks = sent(calls, 'PUT', '/builder/lock').length;
    const beats = sent(calls, 'PUT', '/builder/presence').length;
    await waitFor(
      () => {
        expect(sent(calls, 'PUT', '/builder/presence').length).toBeGreaterThan(beats);
      },
      { timeout: 3_000 },
    );
    expect(sent(calls, 'PUT', '/builder/lock')).toHaveLength(locks);
  });

  it('REQ-330: a page back from the back/forward cache says hello again', async () => {
    const { calls } = await openBuilder();
    await screen.findByRole('list', { name: 'Also here:' });
    const before = sent(calls, 'PUT', '/builder/presence').length;
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false }));
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    await waitFor(() => {
      expect(sent(calls, 'PUT', '/builder/presence')).toHaveLength(before + 1);
    });
  });

  it('REQ-330: the take-over notice ends when the lock ends', async () => {
    let beats = 0;
    await openBuilder({
      routes: {
        [`PUT /workflows/${WF}/builder/presence`]: () => {
          beats += 1;
          return json(
            200,
            beats === 1
              ? answer({ taken_from_you: true, heartbeat_seconds: 1 })
              : answer({ lock: null, heartbeat_seconds: 1 }),
          );
        },
      },
    });
    expect(await screen.findByText(/took over editing/)).toBeInTheDocument();
    await waitFor(
      () => {
        expect(screen.queryByText(/took over editing/)).not.toBeInTheDocument();
      },
      { timeout: 3_000 },
    );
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
