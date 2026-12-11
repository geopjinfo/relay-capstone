// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { PLAY_INTERVAL_MS } from '../../src/components/playback-bar.js';
import { json, type Recorded, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';
const AT = '2026-12-05T00:00:00.000Z';

const ndjson = (lines: unknown[]): Response =>
  new Response(lines.map((l) => `${JSON.stringify(l)}\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson' },
  });

const stepEvent = (seq: number, node_id: string, node_type: string, output: unknown = {}) => ({
  type: 'step',
  seq,
  node_id,
  node_type,
  attempt: 1,
  status: 'succeeded',
  input: {},
  output,
  sent: [],
  at_ms: seq,
});

const CLASSIFIED = { category: 'refund_request', priority: 'high', summary: 's' };
const PATH = [
  stepEvent(1, 'classify', 'ai', CLASSIFIED),
  stepEvent(2, 'route', 'condition', { result: true }),
  { type: 'approval', node_id: 'refund_gate', message: 'm', decision: 'reject', at_ms: 4 },
  { type: 'end', status: 'cancelled', node_id: 'refund_gate', steps_executed: 3, at_ms: 4 },
];

const summary = (over: Record<string, unknown>) => ({
  node_id: null,
  contains_personal_data: true,
  source_run_id: null,
  created_by: 'usr_1',
  created_at: AT,
  updated_at: AT,
  expires_at: AT,
  ...over,
});

async function openBuilder(
  options: { profile?: 'graded' | 'production'; routes?: Record<string, Responder> } = {},
) {
  const sent: unknown[] = [];
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      'GET /ops/flags': () => json(200, { profile: options.profile ?? 'production', flags: [] }),
      [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)),
      'GET /catalog': () => json(200, { nodes: [] }),
      [`GET /workflows/${WF}/samples`]: () => json(200, { samples: [] }),
      'POST /sandbox/simulate': (call: Recorded) => {
        sent.push(JSON.parse(call.body ?? 'null'));
        return ndjson(PATH);
      },
      ...options.routes,
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  const panel = screen.getByRole('region', { name: 'Simulation' });
  return { ...view, canvas, panel, sent, user: userEvent.setup() };
}

const statusOf = (canvas: HTMLElement, id: string): string | null =>
  canvas.querySelector(`[data-id="${id}"] .graph-card`)?.getAttribute('data-status') ?? null;

const calledWith = (calls: Recorded[], method: string, path: string): Recorded[] =>
  calls.filter((c) => c.method === method && c.path === path);

describe('builder test playback, pins and samples', () => {
  it('REQ-335: playback steps the simulated path across the canvas cards', async () => {
    const { panel, canvas, user } = await openBuilder();
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    const playback = await within(panel).findByRole('toolbar', { name: 'Playback' });
    expect(within(playback).getByText('Showing 4 of 4')).toBeInTheDocument();
    expect(statusOf(canvas, 'refund_gate')).toBe('cancelled');
    await user.click(within(playback).getByRole('button', { name: 'Previous event' }));
    await user.click(within(playback).getByRole('button', { name: 'Previous event' }));
    expect(within(playback).getByText('Showing 2 of 4')).toBeInTheDocument();
    expect(statusOf(canvas, 'route')).toBe('succeeded');
    expect(statusOf(canvas, 'refund_gate')).toBe('not_reached');
    expect(within(panel).getByText('route would succeed.').closest('li')).toHaveAttribute(
      'aria-current',
      'step',
    );
    await user.click(within(playback).getByRole('button', { name: 'Next event' }));
    expect(within(playback).getByText('Showing 3 of 4')).toBeInTheDocument();
    expect(statusOf(canvas, 'refund_gate')).toBe('cancelled');
    await user.click(within(playback).getByRole('button', { name: 'Previous event' }));
    await user.click(within(playback).getByRole('button', { name: 'Last event' }));
    expect(statusOf(canvas, 'refund_gate')).toBe('cancelled');
    // Play from the end starts over and moves on by itself until paused.
    await user.click(within(playback).getByRole('button', { name: 'Play' }));
    expect(within(playback).getByText('Showing 1 of 4')).toBeInTheDocument();
    await within(playback).findByText('Showing 2 of 4', {}, { timeout: 3_000 });
    await user.click(within(playback).getByRole('button', { name: 'Pause' }));
    const held = within(playback).getByText(/^Showing \d of 4$/).textContent;
    await new Promise((r) => setTimeout(r, 900));
    expect(within(playback).getByText(/^Showing \d of 4$/).textContent).toBe(held);
  });

  it('REQ-335: an edit stops playback, and Undo does not set it moving again', async () => {
    const { panel, canvas, user } = await openBuilder();
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    const playback = await within(panel).findByRole('toolbar', { name: 'Playback' });
    await user.click(within(playback).getByRole('button', { name: 'Play' }));
    canvas.querySelector<HTMLElement>('[data-id="notify_support"]')?.focus();
    await user.keyboard('{Enter}');
    await user.click(screen.getByRole('button', { name: 'Delete step' }));
    await within(panel).findByText(/Your draft changed after this simulation/);
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(within(panel).queryByText(/Your draft changed/)).toBeNull();
    });
    const held = within(playback).getByText(/^Showing \d of 4$/).textContent;
    expect(within(playback).getByRole('button', { name: 'Play' })).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 900));
    expect(within(playback).getByText(/^Showing \d of 4$/).textContent).toBe(held);
  });

  it('REQ-354: the simulator uses the shared bar: its Event field moves, and a stale result makes it inert', async () => {
    const { panel, canvas, user } = await openBuilder();
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    const playback = await within(panel).findByRole('toolbar', { name: 'Playback' });
    const field = within(playback).getByRole('spinbutton', { name: /Event/ });
    await user.clear(field);
    await user.keyboard('2');
    expect(within(playback).getByText('Showing 2 of 4')).toBeInTheDocument();
    canvas.querySelector<HTMLElement>('[data-id="notify_support"]')?.focus();
    await user.keyboard('{Enter}');
    await user.click(screen.getByRole('button', { name: 'Delete step' }));
    await within(panel).findByText(/Your draft changed after this simulation/);
    for (const name of ['First event', 'Previous event', 'Play', 'Next event', 'Last event'])
      expect(within(playback).getByRole('button', { name })).toHaveAttribute(
        'aria-disabled',
        'true',
      );
    expect(within(playback).getByRole('spinbutton', { name: /Event/ })).toHaveAttribute('readonly');
    await user.click(within(playback).getByRole('button', { name: 'First event' }));
    expect(within(playback).getByText('Showing 2 of 4')).toBeInTheDocument();
  });

  it('REQ-335: when saved pins do not load, pins stay on the page and the panel says so', async () => {
    const { panel, sent, user } = await openBuilder({
      routes: { [`GET /workflows/${WF}/samples`]: () => json(500, {}) },
    });
    expect(
      await within(panel).findByText(/pins last only while this page is open/),
    ).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await user.click(await within(panel).findByRole('button', { name: "Pin classify's output" }));
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await waitFor(() => {
      expect(sent).toHaveLength(2);
    });
    expect(sent[1]).toMatchObject({ pins: { classify: CLASSIFIED } });
  });

  it('REQ-335: pinning an output saves it in production and later simulations use it', async () => {
    let stored: unknown[] = [];
    const { panel, sent, calls, user } = await openBuilder({
      routes: {
        [`GET /workflows/${WF}/samples`]: () => json(200, { samples: stored }),
        [`PUT /workflows/${WF}/pins/classify`]: () => {
          stored = [summary({ id: 'smp_pin', kind: 'pin', node_id: 'classify', name: 'classify' })];
          return json(200, {});
        },
        [`GET /workflows/${WF}/samples/smp_pin`]: () =>
          json(200, {
            ...summary({ id: 'smp_pin', kind: 'pin', node_id: 'classify' }),
            data: CLASSIFIED,
          }),
        [`DELETE /workflows/${WF}/pins/classify`]: () => {
          stored = [];
          return new Response(null, { status: 204 });
        },
      },
    });
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await user.click(await within(panel).findByRole('button', { name: "Pin classify's output" }));
    const pins = await within(panel).findByRole('region', { name: 'Pinned outputs' });
    expect(within(pins).getByText('classify')).toBeInTheDocument();
    expect(within(pins).getByText(/Real runs never read pins/)).toBeInTheDocument();
    const put = calledWith(calls, 'PUT', `/workflows/${WF}/pins/classify`);
    expect(JSON.parse(put[0]?.body ?? 'null')).toEqual({ data: CLASSIFIED });
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await waitFor(() => {
      expect(sent).toHaveLength(2);
    });
    expect(sent[1]).toMatchObject({ pins: { classify: CLASSIFIED } });
    await user.click(within(pins).getByRole('button', { name: 'Unpin classify' }));
    await waitFor(() => {
      expect(within(panel).queryByRole('region', { name: 'Pinned outputs' })).toBeNull();
    });
    expect(calledWith(calls, 'DELETE', `/workflows/${WF}/pins/classify`)).toHaveLength(1);
  });

  it('REQ-335: pins saved earlier load with the builder', async () => {
    const { panel, sent, user } = await openBuilder({
      routes: {
        [`GET /workflows/${WF}/samples`]: () =>
          json(200, {
            samples: [
              summary({ id: 'smp_pin', kind: 'pin', node_id: 'classify', name: 'classify' }),
            ],
          }),
        [`GET /workflows/${WF}/samples/smp_pin`]: () =>
          json(200, {
            ...summary({ id: 'smp_pin', kind: 'pin', node_id: 'classify' }),
            data: { category: 'question' },
          }),
      },
    });
    await within(panel).findByRole('region', { name: 'Pinned outputs' });
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await waitFor(() => {
      expect(sent).toHaveLength(1);
    });
    expect(sent[0]).toMatchObject({ pins: { classify: { category: 'question' } } });
  });

  it('REQ-335: on the graded profile pins stay on the page and no store route is called', async () => {
    const { panel, sent, calls, user } = await openBuilder({ profile: 'graded' });
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await user.click(await within(panel).findByRole('button', { name: "Pin classify's output" }));
    const pins = within(panel).getByRole('region', { name: 'Pinned outputs' });
    expect(within(pins).getByText(/Pins last while this page is open/)).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await waitFor(() => {
      expect(sent).toHaveLength(2);
    });
    expect(sent[1]).toMatchObject({ pins: { classify: CLASSIFIED } });
    expect(calls.some((c) => c.path.includes('/samples') || c.path.includes('/pins/'))).toBe(false);
    expect(within(panel).queryByRole('button', { name: 'Save as a sample' })).toBeNull();
  });

  it('REQ-335: a saved sample fills the trigger body, and the body can be saved as one', async () => {
    const { panel, calls, user } = await openBuilder({
      routes: {
        [`GET /workflows/${WF}/samples`]: () =>
          json(200, { samples: [summary({ id: 'smp_1', kind: 'trigger', name: 'Refund ask' })] }),
        [`GET /workflows/${WF}/samples/smp_1`]: () =>
          json(200, {
            ...summary({ id: 'smp_1', kind: 'trigger', name: 'Refund ask' }),
            data: { message: 'refund' },
          }),
        [`POST /workflows/${WF}/samples`]: () =>
          json(201, { ...summary({ id: 'smp_2', kind: 'trigger', name: 'Copy' }), data: {} }),
      },
    });
    const pick = await within(panel).findByRole('combobox', { name: 'Use a saved sample' });
    expect(
      within(pick).getByRole('option', { name: 'Refund ask (personal data)' }),
    ).toBeInTheDocument();
    await user.selectOptions(pick, 'smp_1');
    const body = within(panel).getByRole('textbox', { name: 'Sample trigger body (JSON)' });
    await waitFor(() => {
      expect(body).toHaveValue(JSON.stringify({ message: 'refund' }, null, 2));
    });
    await user.click(within(panel).getByRole('button', { name: 'Save as a sample' }));
    expect(within(panel).getByRole('alert')).toHaveTextContent('Name the sample first.');
    await user.type(within(panel).getByRole('textbox', { name: 'Sample name' }), 'Copy');
    await user.click(within(panel).getByRole('checkbox', { name: 'Contains personal data' }));
    await user.click(within(panel).getByRole('button', { name: 'Save as a sample' }));
    await waitFor(() => {
      expect(calledWith(calls, 'POST', `/workflows/${WF}/samples`)).toHaveLength(1);
    });
    expect(
      JSON.parse(calledWith(calls, 'POST', `/workflows/${WF}/samples`)[0]?.body ?? ''),
    ).toEqual({
      name: 'Copy',
      data: { message: 'refund' },
      contains_personal_data: false,
    });
  });

  it('REQ-335: playback in the panel moves one event per 700 ms tick', async () => {
    const { panel, user } = await openBuilder();
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    const playback = await within(panel).findByRole('toolbar', { name: 'Playback' });
    await within(playback).findByText('Showing 4 of 4');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      // Play from the end starts over at the first event.
      fireEvent.click(within(playback).getByRole('button', { name: 'Play' }));
      expect(within(playback).getByText('Showing 1 of 4')).toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(PLAY_INTERVAL_MS - 1);
      });
      expect(within(playback).getByText('Showing 1 of 4')).toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(within(playback).getByText('Showing 2 of 4')).toBeInTheDocument();
      // Each position sets a fresh timer once it has rendered, so each tick is its own act.
      act(() => {
        vi.advanceTimersByTime(PLAY_INTERVAL_MS);
      });
      act(() => {
        vi.advanceTimersByTime(PLAY_INTERVAL_MS);
      });
      expect(within(playback).getByText('Showing 4 of 4')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('REQ-335: a pin made while the samples are still loading is kept and saved when they arrive', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Once classify is saved, the store lists it, as the real one does.
    let classifySaved = false;
    const { panel, sent, calls, user } = await openBuilder({
      routes: {
        [`GET /workflows/${WF}/samples`]: async () => {
          await held;
          return json(200, {
            samples: [
              summary({
                id: 'smp_refund',
                kind: 'pin',
                node_id: 'issue_refund',
                name: 'issue_refund',
              }),
              ...(classifySaved
                ? [summary({ id: 'smp_cls', kind: 'pin', node_id: 'classify', name: 'classify' })]
                : []),
            ],
          });
        },
        [`PUT /workflows/${WF}/pins/classify`]: () => {
          classifySaved = true;
          return json(200, {});
        },
        [`GET /workflows/${WF}/samples/smp_cls`]: () =>
          json(200, {
            ...summary({ id: 'smp_cls', kind: 'pin', node_id: 'classify' }),
            data: CLASSIFIED,
          }),
        [`GET /workflows/${WF}/samples/smp_refund`]: () =>
          json(200, {
            ...summary({ id: 'smp_refund', kind: 'pin', node_id: 'issue_refund' }),
            data: { result: false },
          }),
      },
    });
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await user.click(await within(panel).findByRole('button', { name: "Pin classify's output" }));
    release();
    await waitFor(() => {
      expect(calledWith(calls, 'PUT', `/workflows/${WF}/pins/classify`)).toHaveLength(1);
    });
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await waitFor(() => {
      expect(sent).toHaveLength(2);
    });
    expect(sent[1]).toMatchObject({
      pins: { classify: CLASSIFIED, issue_refund: { result: false } },
    });
  });

  it('REQ-335: a failed backlog pin write stays on the page and the other pins still save', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let stored: unknown[] = [];
    const sent: unknown[] = [];
    const { panel, calls, user } = await openBuilder({
      routes: {
        // Both steps are pinnable; the shared path's second step is a condition, which is not.
        'POST /sandbox/simulate': (call) => {
          sent.push(JSON.parse(call.body ?? 'null'));
          return ndjson([
            stepEvent(1, 'classify', 'ai', CLASSIFIED),
            stepEvent(2, 'issue_refund', 'action', { result: false }),
            {
              type: 'end',
              status: 'succeeded',
              node_id: 'issue_refund',
              steps_executed: 2,
              at_ms: 3,
            },
          ]);
        },
        [`GET /workflows/${WF}/samples`]: async () => {
          await held;
          return json(200, { samples: stored });
        },
        [`PUT /workflows/${WF}/pins/classify`]: () => json(500, {}),
        [`PUT /workflows/${WF}/pins/issue_refund`]: () => {
          stored = [
            summary({
              id: 'smp_refund',
              kind: 'pin',
              node_id: 'issue_refund',
              name: 'issue_refund',
            }),
          ];
          return json(200, {});
        },
        [`GET /workflows/${WF}/samples/smp_refund`]: () =>
          json(200, {
            ...summary({ id: 'smp_refund', kind: 'pin', node_id: 'issue_refund' }),
            data: { result: false },
          }),
      },
    });
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await user.click(await within(panel).findByRole('button', { name: "Pin classify's output" }));
    await user.click(
      await within(panel).findByRole('button', { name: "Pin issue_refund's output" }),
    );
    release();
    await waitFor(() => {
      expect(calledWith(calls, 'PUT', `/workflows/${WF}/pins/issue_refund`)).toHaveLength(1);
    });
    // The read that follows the good write must not take the failed pin off the page.
    await waitFor(() => {
      expect(calledWith(calls, 'GET', `/workflows/${WF}/samples/smp_refund`)).toHaveLength(1);
    });
    const pins = await within(panel).findByRole('region', { name: 'Pinned outputs' });
    expect(within(pins).getByRole('button', { name: 'Unpin classify' })).toBeInTheDocument();
    expect(within(pins).getByRole('button', { name: 'Unpin issue_refund' })).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await waitFor(() => {
      expect(sent).toHaveLength(2);
    });
    expect(sent[1]).toMatchObject({
      pins: { classify: CLASSIFIED, issue_refund: { result: false } },
    });
  });

  it("REQ-335: a pin saved while another pin's read is in flight stays on the page", async () => {
    let releaseLoad: () => void = () => undefined;
    const loadHeld = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    let firstReadStarted: () => void = () => undefined;
    const firstRead = new Promise<void>((resolve) => {
      firstReadStarted = resolve;
    });
    let secondReadStarted: () => void = () => undefined;
    const secondRead = new Promise<void>((resolve) => {
      secondReadStarted = resolve;
    });
    const server: unknown[] = [];
    let reads = 0;
    let lastReadFailed = false;
    const sent: unknown[] = [];
    const classifyPin = summary({ id: 'smp_classify', kind: 'pin', node_id: 'classify' });
    const { panel, calls, user } = await openBuilder({
      routes: {
        'POST /sandbox/simulate': (call) => {
          sent.push(JSON.parse(call.body ?? 'null'));
          return ndjson([
            stepEvent(1, 'classify', 'ai', CLASSIFIED),
            stepEvent(2, 'issue_refund', 'action', { result: false }),
            {
              type: 'end',
              status: 'succeeded',
              node_id: 'issue_refund',
              steps_executed: 2,
              at_ms: 3,
            },
          ]);
        },
        [`GET /workflows/${WF}/samples`]: async () => {
          reads += 1;
          if (reads === 1) {
            await loadHeld;
            return json(200, { samples: [] });
          }
          if (reads === 2) {
            // classify's read sees the server before issue_refund's write lands, and is still
            // open when issue_refund's own read starts.
            const snapshot = [...server];
            firstReadStarted();
            await secondRead;
            return json(200, { samples: snapshot });
          }
          secondReadStarted();
          // Fails only after classify's read has settled, cut short by this newer one.
          await new Promise((resolve) => setTimeout(resolve, 50));
          lastReadFailed = true;
          return json(500, {});
        },
        [`GET /workflows/${WF}/samples/smp_classify`]: () =>
          json(200, { ...classifyPin, data: CLASSIFIED }),
        [`PUT /workflows/${WF}/pins/classify`]: () => {
          server.push(classifyPin);
          return json(200, {});
        },
        [`PUT /workflows/${WF}/pins/issue_refund`]: async () => {
          await firstRead;
          server.push(summary({ id: 'smp_refund', kind: 'pin', node_id: 'issue_refund' }));
          return json(200, {});
        },
      },
    });
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await user.click(await within(panel).findByRole('button', { name: "Pin classify's output" }));
    await user.click(
      await within(panel).findByRole('button', { name: "Pin issue_refund's output" }),
    );
    releaseLoad();
    await waitFor(() => {
      expect(lastReadFailed).toBe(true);
    });
    expect(reads).toBe(3);
    expect(calledWith(calls, 'PUT', `/workflows/${WF}/pins/classify`)).toHaveLength(1);
    expect(calledWith(calls, 'PUT', `/workflows/${WF}/pins/issue_refund`)).toHaveLength(1);
    const pins = await within(panel).findByRole('region', { name: 'Pinned outputs' });
    expect(within(pins).getByRole('button', { name: 'Unpin classify' })).toBeInTheDocument();
    expect(within(pins).getByRole('button', { name: 'Unpin issue_refund' })).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await waitFor(() => {
      expect(sent).toHaveLength(2);
    });
    expect(sent[1]).toMatchObject({
      pins: { classify: CLASSIFIED, issue_refund: { result: false } },
    });
  });

  it('REQ-335: a slow pin write cannot land after, and undo, a later unpin', async () => {
    let releaseLoad: () => void = () => undefined;
    const loadHeld = new Promise<void>((resolve) => {
      releaseLoad = resolve;
    });
    let releasePut: () => void = () => undefined;
    const putHeld = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    // What the server ends up holding for classify, in the order the writes land.
    let serverPinned = false;
    const { panel, calls, user } = await openBuilder({
      routes: {
        [`GET /workflows/${WF}/samples`]: async () => {
          await loadHeld;
          return json(200, { samples: [] });
        },
        [`PUT /workflows/${WF}/pins/classify`]: async () => {
          await putHeld;
          serverPinned = true;
          return json(200, {});
        },
        [`DELETE /workflows/${WF}/pins/classify`]: () => {
          serverPinned = false;
          return new Response(null, { status: 204 });
        },
      },
    });
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await user.click(await within(panel).findByRole('button', { name: "Pin classify's output" }));
    releaseLoad();
    await waitFor(() => {
      expect(calledWith(calls, 'PUT', `/workflows/${WF}/pins/classify`)).toHaveLength(1);
    });
    const pins = await within(panel).findByRole('region', { name: 'Pinned outputs' });
    await user.click(within(pins).getByRole('button', { name: 'Unpin classify' }));
    releasePut();
    await waitFor(() => {
      expect(calledWith(calls, 'DELETE', `/workflows/${WF}/pins/classify`)).toHaveLength(1);
    });
    await waitFor(() => {
      expect(serverPinned).toBe(false);
    });
    expect(within(panel).queryByRole('region', { name: 'Pinned outputs' })).toBeNull();
  });

  it('REQ-335: an unpin sticks after a later refresh of the saved pins fails', async () => {
    let stored: unknown[] = [];
    let failReads = false;
    const { panel, calls, user } = await openBuilder({
      routes: {
        [`GET /workflows/${WF}/samples`]: () =>
          failReads ? json(500, {}) : json(200, { samples: stored }),
        [`PUT /workflows/${WF}/pins/classify`]: () => {
          stored = [summary({ id: 'smp_pin', kind: 'pin', node_id: 'classify', name: 'classify' })];
          failReads = true;
          return json(200, {});
        },
        [`DELETE /workflows/${WF}/pins/classify`]: () => new Response(null, { status: 204 }),
      },
    });
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await user.click(await within(panel).findByRole('button', { name: "Pin classify's output" }));
    const pins = await within(panel).findByRole('region', { name: 'Pinned outputs' });
    await user.click(within(pins).getByRole('button', { name: 'Unpin classify' }));
    await waitFor(() => {
      expect(calledWith(calls, 'DELETE', `/workflows/${WF}/pins/classify`)).toHaveLength(1);
    });
    expect(within(panel).queryByRole('region', { name: 'Pinned outputs' })).toBeNull();
  });

  it('REQ-335: the saved-sample note clears on an edit and the next save announces it again', async () => {
    const { panel, user } = await openBuilder({
      routes: {
        [`POST /workflows/${WF}/samples`]: () =>
          json(201, { ...summary({ id: 'smp_2', kind: 'trigger', name: 'Copy' }), data: {} }),
      },
    });
    const name = await within(panel).findByRole('textbox', { name: 'Sample name' });
    const save = within(panel).getByRole('button', { name: 'Save as a sample' });
    await user.type(name, 'Copy');
    await user.click(save);
    const first = await within(panel).findByText('Saved the sample.');
    await user.type(name, 'x');
    expect(within(panel).queryByText('Saved the sample.')).toBeNull();
    await user.click(save);
    const second = await within(panel).findByText('Saved the sample.');
    // A live region announces an element that is added, not text that stays the same.
    expect(second).not.toBe(first);
    expect(first.isConnected).toBe(false);
    expect(second.parentElement).toHaveAttribute('aria-live', 'polite');
  });

  it('REQ-335: leaving the builder aborts the read that follows a pin write', async () => {
    let reads = 0;
    const { panel, calls, user, unmount } = await openBuilder({
      routes: {
        [`GET /workflows/${WF}/samples`]: () => {
          reads += 1;
          // The first read is the builder's own; the one after the write never answers.
          return reads === 1 ? json(200, { samples: [] }) : new Promise<Response>(() => undefined);
        },
        [`PUT /workflows/${WF}/pins/classify`]: () => json(200, {}),
      },
    });
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await user.click(await within(panel).findByRole('button', { name: "Pin classify's output" }));
    const read = await waitFor(() => {
      const c = calledWith(calls, 'GET', `/workflows/${WF}/samples`)[1];
      expect(c).toBeDefined();
      return c;
    });
    expect(read?.signal?.aborted).toBe(false);
    unmount();
    expect(read?.signal?.aborted).toBe(true);
  });

  it('REQ-335: leaving the builder aborts a pin write still in flight', async () => {
    const { panel, calls, user, unmount } = await openBuilder({
      routes: {
        [`PUT /workflows/${WF}/pins/classify`]: () => new Promise<Response>(() => undefined),
      },
    });
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await user.click(await within(panel).findByRole('button', { name: "Pin classify's output" }));
    const put = await waitFor(() => {
      const c = calledWith(calls, 'PUT', `/workflows/${WF}/pins/classify`)[0];
      expect(c).toBeDefined();
      return c;
    });
    expect(put?.signal?.aborted).toBe(false);
    unmount();
    expect(put?.signal?.aborted).toBe(true);
  });
});
