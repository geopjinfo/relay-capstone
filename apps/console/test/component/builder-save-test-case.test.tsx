// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';
const CASES = `/workflows/${WF}/test-cases`;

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

const PATH = [
  stepEvent(1, 'classify', 'ai', { category: 'refund_request', priority: 'high', summary: 's' }),
  stepEvent(2, 'route', 'condition', { result: true }),
  { type: 'approval', node_id: 'refund_gate', message: 'm', decision: 'reject', at_ms: 4 },
  { type: 'end', status: 'cancelled', node_id: 'refund_gate', steps_executed: 3, at_ms: 4 },
];

async function openBuilder(
  options: { profile?: 'graded' | 'production'; routes?: Record<string, Responder> } = {},
) {
  const sent: Record<string, unknown>[] = [];
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      'GET /ops/flags': () => json(200, { profile: options.profile ?? 'production', flags: [] }),
      [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)),
      'GET /catalog': () => json(200, { nodes: [] }),
      [`GET /workflows/${WF}/samples`]: () => json(200, { samples: [] }),
      'POST /sandbox/simulate': (call: Recorded) => {
        const body: unknown = JSON.parse(call.body ?? 'null');
        if (typeof body === 'object' && body !== null) sent.push({ ...body });
        return ndjson(PATH);
      },
      ...options.routes,
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  const panel = screen.getByRole('region', { name: 'Simulation' });
  const user = userEvent.setup();
  await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
  await within(panel).findByRole('toolbar', { name: 'Playback' });
  return { ...view, canvas, panel, sent, user };
}

const puts = (calls: Recorded[]) => calls.filter((c) => c.method === 'PUT');

describe('save a simulation as a test case (REQ-337)', () => {
  it('REQ-337: Save as a test case keeps what ran and expects its end, path and sends', async () => {
    const { panel, sent, calls, user } = await openBuilder({
      routes: {
        [`PUT ${CASES}/refund-rejected`]: () =>
          json(200, { name: 'refund-rejected', case: {}, revision: 1, updated_at: 'x' }),
      },
    });
    await user.type(within(panel).getByLabelText('Test case name'), 'refund-rejected');
    await user.click(within(panel).getByRole('button', { name: 'Save as a test case' }));
    const link = await within(panel).findByRole('link', { name: 'Open the Tests page' });
    expect(link).toHaveAttribute('href', `#/workflows/${WF}/tests`);
    expect(within(panel).getByText(/Saved test case refund-rejected/)).toBeInTheDocument();
    const fixtures = { ...sent[0] };
    delete fixtures['definition'];
    expect(JSON.parse(puts(calls)[0]?.body ?? 'null')).toEqual({
      case: {
        ...fixtures,
        expect: { status: 'cancelled', path: ['classify', 'route'], sends: [] },
      },
      revision: 0,
    });
    expect(within(panel).getByLabelText('Test case name')).toHaveValue('');
  });

  it('REQ-337: a name that isn’t a file name is refused before any call', async () => {
    const { panel, calls, user } = await openBuilder();
    await user.type(within(panel).getByLabelText('Test case name'), 'has space');
    await user.click(within(panel).getByRole('button', { name: 'Save as a test case' }));
    expect(within(panel).getByRole('alert')).toHaveTextContent(
      'Name the test case with up to 100 letters, digits, _ or -, no spaces.',
    );
    expect(puts(calls)).toHaveLength(0);
  });

  it('REQ-337: a name already taken is never overwritten and says so', async () => {
    const { panel, user } = await openBuilder({
      routes: {
        [`PUT ${CASES}/taken`]: () => apiError(409, 'revision_conflict', 'Test case taken exists'),
      },
    });
    await user.type(within(panel).getByLabelText('Test case name'), 'taken');
    await user.click(within(panel).getByRole('button', { name: 'Save as a test case' }));
    expect(await within(panel).findByRole('alert')).toHaveTextContent(
      'A test case named taken already exists. Pick another name.',
    );
    expect(within(panel).getByLabelText('Test case name')).toHaveValue('taken');
    expect(within(panel).queryByRole('link', { name: 'Open the Tests page' })).toBeNull();
  });

  it('REQ-337: a case over the size limit says what to trim instead of the raw error', async () => {
    const { panel, user } = await openBuilder({
      routes: {
        [`PUT ${CASES}/huge`]: () =>
          apiError(413, 'payload_too_large', 'Body is over the 64 KiB limit'),
      },
    });
    await user.type(within(panel).getByLabelText('Test case name'), 'huge');
    await user.click(within(panel).getByRole('button', { name: 'Save as a test case' }));
    expect(await within(panel).findByRole('alert')).toHaveTextContent(
      /over 64 KiB.*Unpin big outputs or trim the trigger/,
    );
    expect(within(panel).queryByText(/payload_too_large/)).toBeNull();
  });

  it('REQ-337: a saved-sample note goes once the next sample save fails', async () => {
    let fail = false;
    const { panel, user } = await openBuilder({
      routes: {
        [`POST /workflows/${WF}/samples`]: () =>
          fail
            ? apiError(500, 'internal_error', 'Sample store down')
            : json(201, {
                id: 'smp_1',
                name: 'one',
                data: {},
                contains_personal_data: false,
                created_at: 'x',
              }),
      },
    });
    const name = within(panel).getByLabelText(/Sample name/);
    await user.type(name, 'one');
    await user.click(within(panel).getByRole('button', { name: 'Save as a sample' }));
    expect(await within(panel).findByText('Saved the sample.')).toBeInTheDocument();
    fail = true;
    await user.type(name, 'two');
    await user.click(within(panel).getByRole('button', { name: 'Save as a sample' }));
    expect(await within(panel).findByRole('alert')).toHaveTextContent('Sample store down');
    expect(within(panel).queryByText('Saved the sample.')).toBeNull();
  });

  it('REQ-337: a run up to a step saves its stop and expects it to stop there', async () => {
    const stopped = [PATH[0], { type: 'end', status: 'stopped', steps_executed: 1, at_ms: 2 }];
    const { panel, canvas, calls, user } = await openBuilder({
      routes: {
        'POST /sandbox/simulate': () => ndjson(stopped),
        [`PUT ${CASES}/stops`]: () =>
          json(200, { name: 'stops', case: {}, revision: 1, updated_at: 'x' }),
      },
    });
    canvas.querySelector<HTMLElement>('[data-id="classify"]')?.focus();
    await user.keyboard('{Enter}');
    await user.click(within(panel).getByRole('button', { name: 'Test up to here' }));
    await within(panel).findByText('Showing 2 of 2');
    await user.type(within(panel).getByLabelText('Test case name'), 'stops');
    await user.click(within(panel).getByRole('button', { name: 'Save as a test case' }));
    await within(panel).findByRole('link', { name: 'Open the Tests page' });
    const saved: unknown = JSON.parse(puts(calls)[0]?.body ?? 'null');
    expect(saved).toMatchObject({
      case: { stop_after: 'classify', expect: { status: 'stopped', path: ['classify'] } },
      revision: 0,
    });
  });

  it('REQ-337: a one-step run replays the last result, so it can’t be saved', async () => {
    const { panel, canvas, sent, user } = await openBuilder();
    expect(within(panel).getByRole('button', { name: 'Save as a test case' })).toBeInTheDocument();
    canvas.querySelector<HTMLElement>('[data-id="route"]')?.focus();
    await user.keyboard('{Enter}');
    await user.click(within(panel).getByRole('button', { name: 'Test this step' }));
    await waitFor(() => {
      expect(sent).toHaveLength(2);
    });
    await waitFor(() => {
      expect(within(panel).queryByRole('button', { name: 'Save as a test case' })).toBeNull();
    });
  });

  it('REQ-337: a draft that differs from the stored workflow can’t be saved and says why', async () => {
    const { panel, canvas, user } = await openBuilder();
    canvas.querySelector<HTMLElement>('[data-id="notify_support"]')?.focus();
    await user.keyboard('{Enter}');
    await user.click(screen.getByRole('button', { name: 'Delete step' }));
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    expect(
      await within(panel).findByText(/Test cases run against the workflow as the server holds it/),
    ).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: 'Save as a test case' })).toBeNull();
  });

  it('REQ-337: a result the draft has moved past can’t be saved', async () => {
    const { panel, canvas, user } = await openBuilder();
    expect(within(panel).getByRole('button', { name: 'Save as a test case' })).toBeInTheDocument();
    canvas.querySelector<HTMLElement>('[data-id="notify_support"]')?.focus();
    await user.keyboard('{Enter}');
    await user.click(screen.getByRole('button', { name: 'Delete step' }));
    await within(panel).findByText(/Your draft changed after this simulation/);
    expect(within(panel).queryByRole('button', { name: 'Save as a test case' })).toBeNull();
  });

  it('REQ-337: outside the production profile there is nowhere to save, so no form', async () => {
    const { panel } = await openBuilder({ profile: 'graded' });
    await waitFor(() => {
      expect(within(panel).getByText('Simulation result')).toBeInTheDocument();
    });
    expect(within(panel).queryByLabelText('Test case name')).toBeNull();
  });
});
