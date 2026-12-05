// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';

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

const REFUND_PATH = [
  stepEvent(1, 'classify', 'ai', { category: 'refund_request', priority: 'high', summary: 's' }),
  stepEvent(2, 'route', 'condition', { result: true }),
  // As the simulator sends a rejection: the gate's decision, then the end.
  { type: 'approval', node_id: 'refund_gate', message: 'm', decision: 'reject', at_ms: 4 },
  { type: 'end', status: 'cancelled', node_id: 'refund_gate', steps_executed: 3, at_ms: 4 },
];

async function openBuilder(simulateRoute: Responder = () => ndjson(REFUND_PATH)) {
  const sent: unknown[] = [];
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)),
      'GET /catalog': () => json(200, { nodes: [] }),
      'POST /sandbox/simulate': (call: Recorded) => {
        sent.push(JSON.parse(call.body ?? 'null'));
        return simulateRoute(call);
      },
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  const panel = screen.getByRole('region', { name: 'Simulation' });
  return { ...view, canvas, panel, sent, user: userEvent.setup() };
}

function card(canvas: HTMLElement, id: string): HTMLElement {
  const found = canvas.querySelector(`[data-id="${id}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`no card ${id}`);
  return found;
}

const statusOf = (canvas: HTMLElement, id: string): string | null =>
  card(canvas, id).querySelector('.graph-card')?.getAttribute('data-status') ?? null;

async function select(user: ReturnType<typeof userEvent.setup>, target: HTMLElement) {
  target.focus();
  await user.keyboard('{Enter}');
}

describe('builder test UX', () => {
  it('REQ-335: run with sample posts the draft and trigger body and shows what would happen', async () => {
    const { panel, canvas, sent, user } = await openBuilder();
    const body = within(panel).getByRole('textbox', { name: 'Sample trigger body (JSON)' });
    await user.clear(body);
    await user.click(body);
    await user.paste('{"message":"refund please","order_id":"ord_2001"}');
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    const result = await within(panel).findByRole('region', { name: 'Simulation result' });
    expect(sent[0]).toMatchObject({
      definition: { entry: 'classify' },
      trigger: { body: { message: 'refund please', order_id: 'ord_2001' } },
    });
    expect(sent[0]).not.toHaveProperty('stop_after');
    const lines = within(result)
      .getAllByRole('listitem')
      .map((li) => li.firstChild?.textContent);
    expect(lines).toEqual([
      'classify would succeed.',
      'route would succeed.',
      'refund_gate would be rejected (simulated decision).',
      'The run would be cancelled after 3 steps.',
    ]);
    // Each step line opens to its input and output.
    expect(within(result).getByText('classify: input and output')).toBeInTheDocument();
    expect(within(result).getByText(/"category": "refund_request"/)).toBeInTheDocument();
    // The path plays onto the canvas, and the canvas says it's a simulation.
    expect(statusOf(canvas, 'classify')).toBe('succeeded');
    expect(statusOf(canvas, 'refund_gate')).toBe('cancelled');
    expect(statusOf(canvas, 'notify_support')).toBe('not_reached');
    expect(
      screen.getByText(/^Simulation: the cards show the path this draft would take/),
    ).toBeInTheDocument();
  });

  it('REQ-335: "Simulation" labels the panel and its result, with no durability claim', async () => {
    const { panel, user } = await openBuilder();
    expect(within(panel).getByRole('heading', { name: 'Simulation' })).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await within(panel).findByRole('heading', { name: 'Simulation result' });
    expect(panel.textContent).toMatch(/^Simulation/);
    expect(panel.textContent).not.toMatch(
      /exactly.once|effectively.once|durab|guarantee|recover|\bwas sent\b|\bsucceeded\b/i,
    );
  });

  it('REQ-335: test up to here sends stop_after for the selected step', async () => {
    const { panel, canvas, sent, user } = await openBuilder(() =>
      ndjson([
        stepEvent(1, 'classify', 'ai'),
        stepEvent(2, 'route', 'condition'),
        { type: 'end', status: 'stopped', node_id: 'route', steps_executed: 2, at_ms: 2 },
      ]),
    );
    await user.click(within(panel).getByRole('button', { name: 'Test up to here' }));
    expect(within(panel).getByRole('alert')).toHaveTextContent(
      'Select one step on the canvas first.',
    );
    expect(sent).toHaveLength(0);
    await select(user, card(canvas, 'route'));
    expect(within(panel).getByText('Selected step: route.')).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: 'Test up to here' }));
    expect(await within(panel).findByText('Stopped after route, as asked.')).toBeInTheDocument();
    expect(sent[0]).toMatchObject({ stop_after: 'route' });
  });

  it('REQ-335: test this step with no step selected says so and sends nothing', async () => {
    const { panel, sent, user } = await openBuilder();
    await user.click(within(panel).getByRole('button', { name: 'Test this step' }));
    expect(within(panel).getByRole('alert')).toHaveTextContent(
      'Select one step on the canvas first.',
    );
    expect(sent).toHaveLength(0);
  });

  it('REQ-335: clearing the result keeps focus in the panel', async () => {
    const { panel, user } = await openBuilder();
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await user.click(await within(panel).findByRole('button', { name: 'Clear the result' }));
    await waitFor(() => {
      expect(within(panel).getByRole('heading', { name: 'Simulation' })).toHaveFocus();
    });
  });

  it('REQ-335: test this step pins earlier steps to the last result so only it runs fresh', async () => {
    const { panel, canvas, sent, user } = await openBuilder();
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await within(panel).findByRole('region', { name: 'Simulation result' });
    await select(user, card(canvas, 'refund_gate'));
    await user.click(within(panel).getByRole('button', { name: 'Test this step' }));
    await waitFor(() => {
      expect(sent).toHaveLength(2);
    });
    const second = sent[1];
    if (typeof second !== 'object' || second === null || !('pins' in second)) {
      throw new Error('no pins sent');
    }
    expect(second).toMatchObject({ stop_after: 'refund_gate' });
    // Only the AI step is pinned: the condition and the gate under test run fresh.
    expect(second.pins).toEqual({
      classify: { category: 'refund_request', priority: 'high', summary: 's' },
    });
  });

  it('REQ-335: simulated approvals and AI answers, including malformed-once, go with the run', async () => {
    const { panel, sent, user } = await openBuilder();
    await user.selectOptions(
      within(panel).getByRole('combobox', { name: 'Simulated decision for refund_gate' }),
      'reject',
    );
    const ai = within(panel).getByRole('group', { name: 'AI step classify' });
    await user.click(within(ai).getByRole('radio', { name: 'My own answer' }));
    expect(
      within(ai).getByText(/category: "refund_request", "complaint" or "question"/),
    ).toBeInTheDocument();
    const answer = within(ai).getByRole('textbox', { name: "classify's answer (JSON)" });
    await user.clear(answer);
    await user.click(answer);
    await user.paste('{"category":"complaint","priority":"low","summary":"x"}');
    await user.click(within(ai).getByRole('checkbox', { name: /First answer isn't JSON/ }));
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await within(panel).findByRole('region', { name: 'Simulation result' });
    expect(sent[0]).toMatchObject({
      approvals: { refund_gate: 'reject' },
      ai: {
        classify: {
          answer: { category: 'complaint', priority: 'low', summary: 'x' },
          malformed_once: true,
        },
      },
    });
  });

  it('REQ-335: input that is not JSON is refused before any call, and api errors show', async () => {
    const { panel, sent, user } = await openBuilder(() =>
      apiError(422, 'invalid_definition', 'entry names no node'),
    );
    const body = within(panel).getByRole('textbox', { name: 'Sample trigger body (JSON)' });
    await user.clear(body);
    await user.type(body, 'nope');
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    expect(within(panel).getByRole('alert')).toHaveTextContent(/^The trigger body isn't JSON/);
    expect(sent).toHaveLength(0);
    await user.clear(body);
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    expect(await within(panel).findByText(/entry names no node/)).toBeInTheDocument();
  });

  it('REQ-335: an edit after a simulation clears the path and marks the result out of date', async () => {
    const { panel, canvas, user } = await openBuilder();
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await within(panel).findByRole('region', { name: 'Simulation result' });
    await select(user, card(canvas, 'notify_support'));
    await user.click(screen.getByRole('button', { name: 'Delete step' }));
    expect(
      await within(panel).findByText(/Your draft changed after this simulation/),
    ).toBeInTheDocument();
    expect(statusOf(canvas, 'classify')).toBeNull();
    expect(screen.queryByText(/^Simulation: the cards show/)).toBeNull();
  });

  it('REQ-335: the panel with a result has no axe violations', async () => {
    const { panel, user } = await openBuilder();
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await within(panel).findByRole('region', { name: 'Simulation result' });
    expect(await axeViolations(panel)).toEqual([]);
  });
});
