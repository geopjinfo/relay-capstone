// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { WorkflowUi } from '@relay/contract';
import { axeViolations } from '../support/axe.js';
import { json, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';

const ndjson = (lines: unknown[]): Response =>
  new Response(lines.map((l) => `${JSON.stringify(l)}\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson' },
  });

const stepEvent = (
  seq: number,
  node_id: string,
  node_type: string,
  at_ms: number,
  over: Record<string, unknown> = {},
) => ({
  type: 'step',
  seq,
  node_id,
  node_type,
  attempt: 1,
  status: 'succeeded',
  input: {},
  output: {},
  sent: [],
  at_ms,
  ...over,
});

// classify fails once and is retried after 2 s on the simulated clock; the gate is rejected.
const REJECTED = [
  stepEvent(1, 'classify', 'ai', 0, {
    status: 'retry',
    output: undefined,
    error: { code: 'ai_timeout', message: 'slow' },
  }),
  stepEvent(1, 'classify', 'ai', 2000, {
    attempt: 2,
    output: { category: 'refund_request', priority: 'high', summary: 's' },
  }),
  stepEvent(2, 'route', 'condition', 2000, { output: { result: true } }),
  { type: 'approval', node_id: 'refund_gate', message: 'm', decision: 'reject', at_ms: 2000 },
  { type: 'end', status: 'cancelled', node_id: 'refund_gate', steps_executed: 3, at_ms: 2000 },
];

// The complaint path reaches notify_support, a step that changes something outside Relay.
const NOTIFIED = [
  stepEvent(1, 'classify', 'ai', 0, {
    output: { category: 'complaint', priority: 'low', summary: 's' },
  }),
  stepEvent(2, 'route', 'condition', 0, { output: { result: false } }),
  stepEvent(3, 'notify_support', 'notify', 0, { sent: [{ channel: 'support' }] }),
  { type: 'end', status: 'succeeded', steps_executed: 3, at_ms: 0 },
];

async function openBuilder(events: unknown[], routes: Record<string, Responder> = {}) {
  const simulate: Responder = () => ndjson(events);
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)),
      'GET /catalog': () => json(200, { nodes: [] }),
      'POST /sandbox/simulate': simulate,
      ...routes,
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  const panel = screen.getByRole('region', { name: 'Simulation' });
  const user = userEvent.setup();
  await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
  await within(panel).findByRole('region', { name: 'Simulation result' });
  return { ...view, canvas, panel, user };
}

function card(canvas: HTMLElement, id: string): HTMLElement {
  const found = canvas.querySelector(`[data-id="${id}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`no card ${id}`);
  return found;
}

const pillOf = (canvas: HTMLElement, id: string): string | null =>
  card(canvas, id).querySelector('[data-test-state]')?.textContent ?? null;

const durationOf = (canvas: HTMLElement, id: string): string | null =>
  card(canvas, id).querySelector('[data-test-duration]')?.textContent ?? null;

async function select(user: ReturnType<typeof userEvent.setup>, target: HTMLElement) {
  target.focus();
  await user.keyboard('{Enter}');
}

describe('run overlay on cards (REQ-517)', () => {
  it('REQ-517: each card shows a labelled pill with an icon and a simulated duration chip', async () => {
    const { canvas } = await openBuilder(REJECTED);
    expect(pillOf(canvas, 'classify')).toBe('Done');
    expect(pillOf(canvas, 'route')).toBe('Done');
    expect(pillOf(canvas, 'refund_gate')).toBe('Rejected');
    expect(pillOf(canvas, 'notify_support')).toBe('Skipped');
    expect(card(canvas, 'classify').querySelector('[data-test-state] svg')).not.toBeNull();
    expect(durationOf(canvas, 'classify')).toBe('Simulated time 2.0 s');
    expect(durationOf(canvas, 'route')).toBe('Simulated time 0 ms');
    // A step the path never reached has no time to show.
    expect(durationOf(canvas, 'notify_support')).toBeNull();
    expect(card(canvas, 'refund_gate')).toHaveAccessibleName(/, test run: Rejected$/);
    // The run page's words stay off a test run's cards.
    expect(within(card(canvas, 'notify_support')).queryByText('Not reached')).toBeNull();
    expect(within(card(canvas, 'classify')).queryByText('succeeded')).toBeNull();
  });

  it('REQ-517: playback shows steps not reached yet as queued, a retry as running', async () => {
    const { canvas, panel, user } = await openBuilder(REJECTED);
    const previous = within(panel).getByRole('button', { name: 'Previous event' });
    await user.click(previous);
    await user.click(previous);
    await user.click(previous);
    await user.click(previous);
    expect(within(panel).getByText('Showing 1 of 5')).toBeInTheDocument();
    expect(pillOf(canvas, 'classify')).toBe('Running');
    expect(pillOf(canvas, 'route')).toBe('Queued');
    expect(pillOf(canvas, 'notify_support')).toBe('Queued');
  });

  it('REQ-416: a routed AI step says which route a real run would call', async () => {
    const routed = [
      stepEvent(1, 'classify', 'ai', 0, {
        route: 'fast',
        output: { category: 'complaint', priority: 'low', summary: 's' },
      }),
      ...NOTIFIED.slice(1),
    ];
    const { canvas, user } = await openBuilder(routed);
    await select(user, card(canvas, 'classify'));
    const run = await screen.findByRole('region', { name: 'This test run' });
    expect(
      within(run).getByText(
        'A real run would call the fast route here. This simulation answered the step itself.',
      ),
    ).toBeInTheDocument();
    await select(user, card(canvas, 'route'));
    const other = await screen.findByRole('region', { name: 'This test run' });
    expect(within(other).queryByText(/would call the .* route/)).toBeNull();
  });

  it('REQ-517: the inspector has a "This test run" card in would-words for the selected step', async () => {
    const { canvas, user } = await openBuilder(REJECTED);
    await select(user, card(canvas, 'classify'));
    const run = await screen.findByRole('region', { name: 'This test run' });
    expect(within(run).getByText('Done')).toBeInTheDocument();
    expect(
      within(run)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['classify would fail and try again (attempt 1).', 'classify would succeed.']);
    expect(run).toHaveTextContent('Simulated time counts only retry waits and delays');

    await select(user, card(canvas, 'notify_support'));
    const skipped = await screen.findByRole('region', { name: 'This test run' });
    expect(skipped).toHaveTextContent("The draft's path would not reach this step");
  });

  it('REQ-517: a side-effect step shows its REQ-480 badge and never claims a send', async () => {
    const { canvas, user } = await openBuilder(NOTIFIED);
    expect(pillOf(canvas, 'notify_support')).toBe('Done');
    expect(pillOf(canvas, 'refund_gate')).toBe('Skipped');
    await select(user, card(canvas, 'notify_support'));
    const run = await screen.findByRole('region', { name: 'This test run' });
    expect(within(run).getByText('Sent once')).toBeInTheDocument();
    expect(run).toHaveTextContent(
      'A real run would make 1 request here. This simulation made none.',
    );
    expect(run.textContent).not.toMatch(/\bwas sent\b|\bdelivered\b|\bsucceeded\b/i);
    expect(await axeViolations(run)).toEqual([]);
  });

  it('REQ-517: cards with the overlay have no axe violations', async () => {
    const { canvas } = await openBuilder(REJECTED);
    expect(await axeViolations(card(canvas, 'classify'))).toEqual([]);
    expect(await axeViolations(card(canvas, 'refund_gate'))).toEqual([]);
  });

  it('REQ-517: the card keeps its data-status and drops the run page step number', async () => {
    const { canvas } = await openBuilder(REJECTED);
    const root = card(canvas, 'refund_gate').querySelector('.graph-card');
    expect(root?.getAttribute('data-status')).toBe('cancelled');
    expect(within(card(canvas, 'classify')).queryByText(/^Step \d/)).toBeNull();
  });

  it('REQ-517: a step the path reaches twice says how often it would run', async () => {
    const { canvas } = await openBuilder([
      stepEvent(1, 'classify', 'ai', 0),
      stepEvent(2, 'classify', 'ai', 0),
      { type: 'end', status: 'succeeded', steps_executed: 2, at_ms: 0 },
    ]);
    expect(within(card(canvas, 'classify')).getByText('would run 2 times')).toBeInTheDocument();
  });

  it('REQ-517: after "test up to here" a later step says the test stopped before it', async () => {
    const { canvas, user } = await openBuilder([
      stepEvent(1, 'classify', 'ai', 0),
      { type: 'end', status: 'stopped', node_id: 'classify', steps_executed: 1, at_ms: 0 },
    ]);
    expect(pillOf(canvas, 'route')).toBe('Skipped');
    await select(user, card(canvas, 'route'));
    const run = await screen.findByRole('region', { name: 'This test run' });
    expect(run).toHaveTextContent('The test stopped after classify, as asked, before this step.');
  });

  it('REQ-517: a stop names the step by its plain name, and an untaken branch is not "stopped"', async () => {
    // The production builder reads plain step names from the stored layout (REQ-313).
    const ui: WorkflowUi = {
      schema: 1,
      nodes: { issue_refund: { x: 0, y: 0, label: 'Pay the refund' } },
      notes: [],
      groups: [],
    };
    const { canvas, user } = await openBuilder(
      [
        stepEvent(1, 'classify', 'ai', 0),
        stepEvent(2, 'route', 'condition', 0, { output: { result: true } }),
        { type: 'approval', node_id: 'refund_gate', message: 'm', decision: 'approve', at_ms: 0 },
        stepEvent(3, 'refund_gate', 'approval', 0),
        stepEvent(4, 'issue_refund', 'order_action', 0),
        { type: 'end', status: 'stopped', node_id: 'issue_refund', steps_executed: 4, at_ms: 0 },
      ],
      {
        'GET /ops/flags': () => json(200, { profile: 'production', flags: [] }),
        [`GET /workflows/${WF}/builder`]: () =>
          json(200, { workflow: workflowFor(WF), ui, revision: 1, updated_at: null }),
      },
    );
    await within(canvas).findByText('Pay the refund');
    await select(user, card(canvas, 'notify_customer'));
    const after = await screen.findByRole('region', { name: 'This test run' });
    expect(after).toHaveTextContent(
      'The test stopped after Pay the refund, as asked, before this step.',
    );
    await select(user, card(canvas, 'notify_support'));
    const branch = await screen.findByRole('region', { name: 'This test run' });
    expect(branch).toHaveTextContent(
      "The draft's path would not reach this step in this test run.",
    );
    expect(branch).not.toHaveTextContent(/stopped/);
  });

  it('REQ-517: a step that used its pinned output says a real run would run it', async () => {
    const pinned = [stepEvent(1, 'classify', 'ai', 0, { pinned: true }), ...NOTIFIED.slice(1)];
    const { canvas, user } = await openBuilder(pinned);
    await select(user, card(canvas, 'classify'));
    const run = await screen.findByRole('region', { name: 'This test run' });
    expect(
      within(run).getByText('A real run would run this step instead of using the pinned output.'),
    ).toBeInTheDocument();
    await select(user, card(canvas, 'route'));
    const other = await screen.findByRole('region', { name: 'This test run' });
    expect(other).not.toHaveTextContent(/pinned output/);
  });

  it("REQ-517: a step past the simulator's limit says a longer run might still reach it", async () => {
    const { canvas, user } = await openBuilder([
      stepEvent(1, 'classify', 'ai', 0),
      { type: 'end', status: 'budget_exceeded', steps_executed: 1, at_ms: 0 },
    ]);
    expect(pillOf(canvas, 'route')).toBe('Skipped');
    await select(user, card(canvas, 'route'));
    const run = await screen.findByRole('region', { name: 'This test run' });
    expect(run).toHaveTextContent(
      'The simulation reached its limit before this step, so a longer run might still reach it.',
    );
  });
});
