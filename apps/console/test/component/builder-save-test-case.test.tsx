// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { ValidateResponse } from '@relay/contract';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';
const workflow = workflowFor(WF);
const CLEAN: ValidateResponse = { valid: true, errors: [], warnings: [], lint: [] };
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
      [`GET /workflows/${WF}`]: () => json(200, workflow),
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

  it('REQ-337: once an edited draft is published, the result on screen can be saved', async () => {
    let stored: Record<string, unknown> = { ...workflow };
    const { panel, canvas, calls, user } = await openBuilder({
      routes: {
        [`GET /workflows/${WF}`]: () => json(200, stored),
        'POST /workflows/validate': () => json(200, CLEAN),
        [`PUT /workflows/${WF}`]: (call: Recorded) => {
          const definition: unknown = JSON.parse(call.body ?? 'null');
          stored = { ...stored, status: 'draft', definition };
          return json(200, stored);
        },
        [`POST /workflows/${WF}/publish`]: () => json(200, { ...stored, status: 'published' }),
        [`PUT ${CASES}/after-publish`]: () =>
          json(200, { name: 'after-publish', case: {}, revision: 1, updated_at: 'x' }),
      },
    });
    canvas.querySelector<HTMLElement>('[data-id="notify_support"]')?.focus();
    await user.keyboard('{Enter}');
    await user.click(screen.getByRole('button', { name: 'Delete step' }));
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await within(panel).findByText(/Test cases run against the workflow as the server holds it/);
    await user.click(screen.getByRole('button', { name: 'Publish…' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Publish workflow' });
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: 'Publish' })).toBeEnabled();
    });
    await user.click(within(dialog).getByRole('button', { name: 'Publish' }));
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
    expect(
      within(panel).queryByText(/Test cases run against the workflow as the server holds it/),
    ).toBeNull();
    await user.type(within(panel).getByLabelText('Test case name'), 'after-publish');
    await user.click(within(panel).getByRole('button', { name: 'Save as a test case' }));
    await within(panel).findByRole('link', { name: 'Open the Tests page' });
    expect(puts(calls).map((c) => c.path)).toEqual([`/workflows/${WF}`, `${CASES}/after-publish`]);
  });

  it('REQ-337: a saved-sample note goes once the next simulation fails', async () => {
    let fail = false;
    const { panel, user } = await openBuilder({
      routes: {
        'POST /sandbox/simulate': () =>
          fail ? apiError(500, 'internal_error', 'Simulator down') : ndjson(PATH),
        [`POST /workflows/${WF}/samples`]: () =>
          json(201, {
            id: 'smp_1',
            name: 'one',
            data: {},
            contains_personal_data: false,
            created_at: 'x',
          }),
      },
    });
    await user.type(within(panel).getByLabelText(/Sample name/), 'one');
    await user.click(within(panel).getByRole('button', { name: 'Save as a sample' }));
    expect(await within(panel).findByText('Saved the sample.')).toBeInTheDocument();
    fail = true;
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    expect(await within(panel).findByRole('alert')).toHaveTextContent('Simulator down');
    expect(within(panel).queryByText('Saved the sample.')).toBeNull();
  });
});

describe('save a test case after a describe review is kept (REQ-337)', () => {
  const DRAFTED: typeof workflow.definition = {
    ...workflow.definition,
    entry: 'tell_team',
    nodes: [
      {
        id: 'tell_team',
        type: 'notify',
        params: { channel: 'chat', to: '#support', message: 'New order' },
        next: null,
      },
    ],
  };
  const UI = { schema: 1, nodes: {}, notes: [], groups: [] };

  it('REQ-337: a definition the server reshapes on commit still lets the kept draft be saved', async () => {
    const tell = DRAFTED.nodes[0];
    if (tell === undefined) throw new Error('no step');
    // The commit answers with a default filled in: same workflow, different shape.
    const reshaped: typeof workflow.definition = {
      ...DRAFTED,
      nodes: [{ ...tell, params: { ...tell.params, format: 'text' } }],
    };
    const view = renderSignedIn({
      hash: `#/workflows/${WF}/builder`,
      routes: {
        'GET /ops/flags': () =>
          json(200, {
            profile: 'production',
            flags: [
              {
                name: 'NL_COMPILER_ENABLED',
                value: true,
                source: 'env',
                graded: 'forced_off',
                description: 'compiler',
              },
            ],
          }),
        [`GET /workflows/${WF}`]: () => json(200, workflow),
        'GET /catalog': () => json(200, { nodes: [], triggers: [] }),
        'POST /workflows/validate': () => json(200, CLEAN),
        [`GET /workflows/${WF}/samples`]: () => json(200, { samples: [] }),
        [`GET /workflows/${WF}/builder/draft`]: () =>
          json(200, { draft: null, commit_unpublishes: true }),
        [`POST /workflows/${WF}/builder/draft/compile`]: () =>
          json(200, {
            draft: {
              definition: DRAFTED,
              ui: UI,
              revision: 3,
              stale: false,
              updated_at: '2026-12-08T10:00:00Z',
            },
            commit_unpublishes: true,
            explanation: 'Tells the support channel about each order.',
            warnings: [],
          }),
        [`POST /workflows/${WF}/builder/draft/commit`]: () =>
          json(200, {
            workflow: { ...workflow, status: 'draft', definition: reshaped },
            ui: UI,
            revision: 1,
            updated_at: null,
          }),
        'POST /sandbox/simulate': () =>
          ndjson([
            stepEvent(1, 'tell_team', 'notify'),
            { type: 'end', status: 'succeeded', node_id: 'tell_team', steps_executed: 1, at_ms: 2 },
          ]),
        [`PUT ${CASES}/kept`]: () =>
          json(200, { name: 'kept', case: {}, revision: 1, updated_at: 'x' }),
      },
    });
    const user = userEvent.setup();
    const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
    await within(canvas).findByText('refund_gate');
    await user.type(
      await screen.findByLabelText('What should this workflow do?'),
      'Tell support about orders',
    );
    await user.click(screen.getByRole('button', { name: 'Draft it' }));
    const review = await screen.findByRole('region', { name: 'Drafted from your description' });
    await user.click(within(review).getByRole('button', { name: 'Keep' }));
    await screen.findByText('Kept. The workflow now has what the editor shows.');
    const panel = screen.getByRole('region', { name: 'Simulation' });
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await within(panel).findByRole('toolbar', { name: 'Playback' });
    expect(
      within(panel).queryByText(/Test cases run against the workflow as the server holds it/),
    ).toBeNull();
    await user.type(within(panel).getByLabelText('Test case name'), 'kept');
    await user.click(within(panel).getByRole('button', { name: 'Save as a test case' }));
    await within(panel).findByRole('link', { name: 'Open the Tests page' });
    expect(puts(view.calls).map((c) => c.path)).toEqual([`${CASES}/kept`]);
  });
});
