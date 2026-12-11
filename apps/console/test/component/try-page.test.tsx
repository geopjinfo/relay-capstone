// @vitest-environment jsdom
import '../support/dom.js';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  TemplateManifest,
  type DemoRunList,
  type DemoWorkflowList,
  type Run,
} from '@relay/contract';
import { beforeEach, describe, expect, it } from 'vitest';
import { BUTTON_VARIANTS } from '../../src/components/button.js';
import { createApiClient } from '../../src/api/api-fetch.js';
import { createVisitorStore } from '../../src/api/demo-visitor-store.js';
import {
  IDLE_POLL_MS,
  LIST_POLL_MS,
  MAX_BACKOFF_MS,
  RUN_POLL_MS,
} from '../../src/hooks/polling.js';
import { trialPoll } from '../../src/routes/try/use-trial.js';
import { SHOWCASE_SAMPLES } from '../../src/routes/try/try-page.js';
import { createTokenStore } from '../../src/api/token-store.js';
import { App } from '../../src/app/app.js';
import { createQueryClient } from '../../src/app/query-client.js';
import { axeViolations } from '../support/axe.js';
import { apiError, fakeFetch, json, type Recorded, type Responder } from '../support/fake-api.js';
import { runOf, stepOf } from '../support/fixtures.js';

// REQ-486 part two: `#/try` is the hosted trial, outside the console's sign-in. It gets a visitor
// token from the open /demo api and sends only that.
const TOKEN = `rdv_${'A'.repeat(43)}`;
const EXPIRES = '2099-01-01T00:00:00.000Z';
const EXPENSE = 'wf_expense_approval';

const WORKFLOWS: DemoWorkflowList = {
  workflows: [
    {
      workflow_id: EXPENSE,
      name: 'Expense approval',
      description: 'Over $100 needs a finance approval.',
    },
  ],
};

function renderTry(
  routes: Record<string, Responder>,
  opts: { stored?: boolean; platformToken?: string; now?: () => number; expires?: string } = {},
) {
  window.sessionStorage.clear();
  if (opts.platformToken !== undefined) {
    window.sessionStorage.setItem('relay.token', opts.platformToken);
  }
  if (opts.stored === true) {
    window.sessionStorage.setItem('relay.demo.visitor', TOKEN);
    window.sessionStorage.setItem('relay.demo.visitor_expires', opts.expires ?? EXPIRES);
  }
  window.location.hash = '#/try';
  const tokens = createTokenStore(window.sessionStorage);
  const visitors = createVisitorStore(window.sessionStorage, opts.now);
  const fake = fakeFetch(routes);
  const client = createApiClient({ fetch: fake.fetch, tokens });
  const demo = { client: createApiClient({ fetch: fake.fetch, tokens: visitors }), visitors };
  const view = render(
    <App services={{ client, tokens, demo }} queryClient={createQueryClient()} />,
  );
  return { ...view, calls: fake.calls, visitors };
}

// Under jsdom import.meta.url isn't a file URL, so find the repo from the working directory.
function templateManifest(id: string): TemplateManifest {
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    const file = join(dir, 'templates', id, 'manifest.json');
    if (existsSync(file)) return TemplateManifest.parse(JSON.parse(readFileSync(file, 'utf8')));
    if (dirname(dir) === dir) throw new Error(`templates/${id} not found`);
  }
}

const visitorCreated: Responder = () =>
  json(201, { visitor_id: 'dv_1', token: TOKEN, expires_at: EXPIRES });

beforeEach(() => {
  window.sessionStorage.clear();
});

describe('#/try (hosted trial)', () => {
  it('REQ-486: shows the trial without the token prompt, and joins with no credential', async () => {
    const user = userEvent.setup();
    const { calls, container } = renderTry({
      'POST /demo/visitors': visitorCreated,
      'GET /demo/workflows': () => json(200, WORKFLOWS),
      'GET /demo/runs': () => json(200, { runs: [] } satisfies DemoRunList),
    });
    expect(await screen.findByRole('heading', { level: 1, name: 'Try Relay' })).toBeInTheDocument();
    expect(screen.queryByLabelText(/api token/i)).not.toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Start the trial' }));
    expect(await screen.findByRole('button', { name: 'Start Expense approval' })).toBeEnabled();
    const join = calls.find((c) => c.path === '/demo/visitors');
    expect(join?.headers.get('authorization')).toBeNull();
    const list = calls.find((c) => c.path === '/demo/workflows');
    expect(list?.headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
    // Only the demo api and the chaos demo's probe are called: no platform route, no session probe.
    expect(
      calls.every((c: Recorded) => c.path.startsWith('/demo/') || c.path === '/chaos/demo/stats'),
    ).toBe(true);
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-486: the page is framed in panels, with an empty run list and numbered step rows', async () => {
    const user = userEvent.setup();
    let runs: DemoRunList['runs'] = [];
    const { container } = renderTry(
      {
        'GET /demo/workflows': () => json(200, WORKFLOWS),
        'POST /demo/runs': () => {
          runs = [
            {
              run_id: 'run_t2',
              workflow_id: EXPENSE,
              status: 'running',
              created_at: '2026-12-08T00:00:00.000Z',
              finished_at: null,
            },
          ];
          return json(202, { run_id: 'run_t2', status: 'queued' });
        },
        'GET /demo/runs': () => json(200, { runs } satisfies DemoRunList),
        'GET /demo/runs/run_t2': () =>
          json(
            200,
            runOf(EXPENSE, {
              run_id: 'run_t2',
              steps: [
                stepOf({ step_seq: 1, node_id: 'is_large', type: 'condition' }),
                stepOf({
                  step_seq: 2,
                  node_id: 'finance_gate',
                  type: 'approval',
                  status: 'running',
                }),
              ],
            }),
          ),
      },
      { stored: true },
    );
    expect(await screen.findByText('Showcase · Demo instance')).toBeInTheDocument();
    expect(await screen.findByRole('region', { name: 'Start a run' })).toBeInTheDocument();
    const yours = screen.getByRole('region', { name: 'Your runs' });
    expect(await within(yours).findByRole('region', { name: 'No runs yet' })).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Start Expense approval' }));
    const panel = await screen.findByRole('region', { name: 'Run run_t2' });
    expect(within(panel).getByRole('heading', { level: 2 })).toHaveTextContent('Expense approval');
    const rows = within(panel).getAllByRole('listitem');
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringMatching(/^1\.is_large.*Succeeded/),
      expect.stringMatching(/^2\.finance_gate.*Running/),
    ]);
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-486: starts a run with the sample input, then approves it when it waits', async () => {
    const user = userEvent.setup();
    let status: Run['status'] = 'waiting_approval';
    const run = (): Run =>
      runOf(EXPENSE, {
        run_id: 'run_t1',
        status,
        steps: [
          stepOf({ step_seq: 1, node_id: 'is_large', type: 'condition' }),
          stepOf({ step_seq: 2, node_id: 'finance_gate', type: 'approval', status: 'waiting' }),
        ],
      });
    const { calls } = renderTry(
      {
        'GET /demo/workflows': () => json(200, WORKFLOWS),
        'POST /demo/runs': () => json(202, { run_id: 'run_t1', status: 'queued' }),
        'GET /demo/runs': () =>
          json(200, {
            runs: [
              {
                run_id: 'run_t1',
                workflow_id: EXPENSE,
                status,
                created_at: '2026-12-08T00:00:00.000Z',
                finished_at: null,
              },
            ],
          } satisfies DemoRunList),
        'GET /demo/runs/run_t1': () => json(200, run()),
        'POST /demo/runs/run_t1/approve': () => {
          status = 'succeeded';
          return json(200, {
            id: 'apr_1',
            run_id: 'run_t1',
            workflow_id: EXPENSE,
            node_id: 'finance_gate',
            step_seq: 2,
            message: 'Expense of $250',
            status: 'approved',
            decided_by: 'demo-approver',
            decided_at: '2026-12-08T00:00:01.000Z',
            created_at: '2026-12-08T00:00:00.000Z',
            run_status: 'waiting_approval',
          });
        },
      },
      { stored: true },
    );
    await user.click(await screen.findByRole('button', { name: 'Start Expense approval' }));
    const start = calls.find((c) => c.method === 'POST' && c.path === '/demo/runs');
    expect(JSON.parse(start?.body ?? '{}')).toEqual({
      workflow_id: EXPENSE,
      input: {
        amount_usd: 250,
        employee_email: 'dev1@example.com',
        description: 'Team offsite lunch',
      },
    });
    await user.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() => {
      expect(calls.some((c) => c.path === '/demo/runs/run_t1/approve')).toBe(true);
    });
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    });
  });

  it('REQ-486: a run in "Your runs" reads as a link, not white text on a transparent button', async () => {
    renderTry(
      {
        'GET /demo/workflows': () => json(200, WORKFLOWS),
        'GET /demo/runs': () =>
          json(200, {
            runs: [
              {
                run_id: 'run_t1',
                workflow_id: EXPENSE,
                status: 'failed',
                created_at: '2026-12-08T00:00:00.000Z',
                finished_at: '2026-12-08T00:00:01.000Z',
              },
            ],
          } satisfies DemoRunList),
      },
      { stored: true },
    );
    const open = await screen.findByRole('button', { name: new RegExp(`${EXPENSE} · run_t1`) });
    // jsdom applies no stylesheet, so check the classes: the bare button rule is ink on white text.
    for (const cls of BUTTON_VARIANTS.link.split(' ')) expect(open).toHaveClass(cls);
  });

  it('REQ-509: a showcase says its AI is scripted, and starts with the picked template sample', async () => {
    const user = userEvent.setup();
    const TRIAGE = 'wf_triage_guarded';
    const { calls, container } = renderTry(
      {
        'GET /demo/workflows': () =>
          json(200, {
            workflows: [
              {
                workflow_id: TRIAGE,
                name: 'Support triage with injection defence',
                description: null,
              },
            ],
          } satisfies DemoWorkflowList),
        'POST /demo/runs': () => json(202, { run_id: 'run_r1', status: 'queued' }),
        'GET /demo/runs': () => json(200, { runs: [] } satisfies DemoRunList),
      },
      { stored: true },
    );
    expect(await screen.findByText(/scripted demo model/)).toBeInTheDocument();
    const input = screen.getByLabelText('Input (JSON)');
    expect(input).toHaveValue(JSON.stringify(SHOWCASE_SAMPLES[TRIAGE]?.[0]?.input, null, 2));
    await user.selectOptions(screen.getByLabelText('Sample'), 'Try an injection');
    await user.click(
      screen.getByRole('button', { name: 'Start Support triage with injection defence' }),
    );
    await waitFor(() => {
      expect(calls.some((c) => c.method === 'POST' && c.path === '/demo/runs')).toBe(true);
    });
    const start = calls.find((c) => c.method === 'POST' && c.path === '/demo/runs');
    expect(JSON.parse(start?.body ?? '{}')).toEqual({
      workflow_id: TRIAGE,
      input: SHOWCASE_SAMPLES[TRIAGE]?.find((x) => x.name === 'Try an injection')?.input,
    });
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-509: an edited input shows as your own, and a sample can be picked again', async () => {
    const user = userEvent.setup();
    const TRIAGE = 'wf_triage_guarded';
    renderTry(
      {
        'GET /demo/workflows': () =>
          json(200, {
            workflows: [
              {
                workflow_id: TRIAGE,
                name: 'Support triage with injection defence',
                description: null,
              },
            ],
          } satisfies DemoWorkflowList),
        'GET /demo/runs': () => json(200, { runs: [] } satisfies DemoRunList),
      },
      { stored: true },
    );
    const picker = await screen.findByLabelText('Sample');
    const input = screen.getByLabelText('Input (JSON)');
    const injection = JSON.stringify(
      SHOWCASE_SAMPLES[TRIAGE]?.find((x) => x.name === 'Try an injection')?.input,
      null,
      2,
    );
    await user.selectOptions(picker, 'Try an injection');
    expect(picker).toHaveDisplayValue('Try an injection');
    await user.type(input, ' ');
    expect(picker).toHaveDisplayValue('Your own input');
    await user.selectOptions(picker, 'Try an injection');
    expect(input).toHaveValue(injection);
    expect(screen.queryByRole('option', { name: 'Your own input' })).not.toBeInTheDocument();
  });

  it('REQ-509: a workflow that is not a showcase gets no scripted-model note or sample list', async () => {
    renderTry(
      {
        'GET /demo/workflows': () => json(200, WORKFLOWS),
        'GET /demo/runs': () => json(200, { runs: [] } satisfies DemoRunList),
      },
      { stored: true },
    );
    await screen.findByRole('button', { name: 'Start Expense approval' });
    expect(screen.queryByText(/scripted demo model/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Sample')).not.toBeInTheDocument();
  });

  it("REQ-509: the showcase samples on the page are the templates' own sample inputs", () => {
    expect(Object.keys(SHOWCASE_SAMPLES)).toEqual([
      'wf_refund_once',
      'wf_triage_guarded',
      'wf_incident_rollback',
    ]);
    for (const [id, samples] of Object.entries(SHOWCASE_SAMPLES)) {
      // One per distinct input, in the template's order; a gate-only variant is the visitor's call.
      const fromTemplate: { name: string; input: unknown }[] = [];
      for (const s of templateManifest(id).samples) {
        const input = s.fixtures.trigger?.body;
        const seen = fromTemplate.some((t) => JSON.stringify(t.input) === JSON.stringify(input));
        if (!seen) fromTemplate.push({ name: s.name, input });
      }
      expect(samples).toEqual(fromTemplate);
    }
  });

  it('REQ-486: refuses input that is not a JSON object before calling the api', async () => {
    const user = userEvent.setup();
    const { calls } = renderTry(
      {
        'GET /demo/workflows': () => json(200, WORKFLOWS),
        'GET /demo/runs': () => json(200, { runs: [] } satisfies DemoRunList),
      },
      { stored: true },
    );
    const box = await screen.findByLabelText('Input (JSON)');
    await user.clear(box);
    await user.type(box, 'not json');
    expect(box).toHaveAccessibleDescription(/^Not valid JSON/);
    await user.clear(box);
    await user.type(box, '[[1]');
    expect(box).toHaveAccessibleDescription('The input must be a JSON object, like {}.');
    await user.clear(box);
    await user.type(box, '{{"__proto__": {{}}');
    expect(box).toHaveAccessibleDescription(/__proto__/);
    expect(screen.getByRole('button', { name: 'Start Expense approval' })).toBeDisabled();
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('REQ-486: says so when the server has no trial, or the visitor is over a limit', async () => {
    const user = userEvent.setup();
    renderTry({ 'POST /demo/visitors': () => apiError(404, 'not_found', 'no route') });
    await user.click(await screen.findByRole('button', { name: 'Start the trial' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "The trial isn't open on this server.",
    );

    cleanup();
    renderTry({
      'POST /demo/visitors': () =>
        apiError(429, 'rate_limited', 'too many', { 'retry-after': '3600' }),
    });
    await user.click(await screen.findByRole('button', { name: 'Start the trial' }));
    expect(
      await screen.findByText('You have reached the trial limit for now. Try again in an hour.'),
    ).toBeInTheDocument();

    cleanup();
    renderTry({ 'POST /demo/visitors': () => apiError(503, 'unavailable', 'database down') });
    await user.click(await screen.findByRole('button', { name: 'Start the trial' }));
    expect(
      await screen.findByText('The demo is busy right now. Try again in a minute.'),
    ).toBeInTheDocument();
  });

  it('REQ-486: an expired stored token reads as none, and a refused one is dropped', async () => {
    window.sessionStorage.setItem('relay.demo.visitor', TOKEN);
    window.sessionStorage.setItem('relay.demo.visitor_expires', '2000-01-01T00:00:00.000Z');
    expect(createVisitorStore(window.sessionStorage).get()).toBeNull();
    await Promise.resolve();
    expect(window.sessionStorage.getItem('relay.demo.visitor')).toBeNull();

    const { visitors } = renderTry(
      {
        'GET /demo/workflows': () => apiError(401, 'unauthorized', 'gone'),
        'GET /demo/runs': () => apiError(401, 'unauthorized', 'gone'),
      },
      { stored: true },
    );
    expect(await screen.findByRole('button', { name: 'Start the trial' })).toBeInTheDocument();
    expect(visitors.get()).toBeNull();
  });

  it('REQ-486: a token that lapses mid-visit sends the visitor back to the join screen', async () => {
    let now = Date.parse('2026-12-08T00:00:00.000Z');
    window.sessionStorage.setItem('relay.demo.visitor', TOKEN);
    window.sessionStorage.setItem('relay.demo.visitor_expires', '2026-12-08T00:00:10.000Z');
    const visitors = createVisitorStore(window.sessionStorage, () => now);
    const seen: (string | null)[] = [];
    visitors.subscribe(() => {
      seen.push(visitors.get());
    });
    expect(visitors.get()).toBe(TOKEN);
    now += 11_000;
    expect(visitors.get()).toBeNull();
    // Dropped right after the read, and subscribers hear of it once.
    await Promise.resolve();
    expect(window.sessionStorage.getItem('relay.demo.visitor')).toBeNull();
    expect(window.sessionStorage.getItem('relay.demo.visitor_expires')).toBeNull();
    expect(seen).toEqual([null]);
    // set() keeps the expiry setVisitor stored; with none stored the token stays unusable.
    visitors.set(TOKEN);
    expect(visitors.get()).toBeNull();
  });

  it('REQ-486: never sends the console token to the demo api, even when one is stored', async () => {
    const user = userEvent.setup();
    const platform = 'relay-platform-token-that-must-stay-home';
    const { calls } = renderTry(
      {
        'POST /demo/visitors': visitorCreated,
        'GET /demo/workflows': () => json(200, WORKFLOWS),
        'GET /demo/runs': () => json(200, { runs: [] } satisfies DemoRunList),
      },
      { platformToken: platform },
    );
    await user.click(await screen.findByRole('button', { name: 'Start the trial' }));
    expect(await screen.findByRole('button', { name: 'Start Expense approval' })).toBeEnabled();
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(c.headers.get('authorization') ?? '', c.path).not.toContain(platform);
    }
  });

  it('REQ-486: rejecting a waiting run sends reject and shows it cancelled', async () => {
    const user = userEvent.setup();
    let status: Run['status'] = 'waiting_approval';
    const { calls } = renderTry(
      {
        'GET /demo/workflows': () => json(200, WORKFLOWS),
        'GET /demo/runs': () =>
          json(200, {
            runs: [
              {
                run_id: 'run_t2',
                workflow_id: EXPENSE,
                status,
                created_at: '2026-12-08T00:00:00.000Z',
                finished_at: null,
              },
            ],
          } satisfies DemoRunList),
        'GET /demo/runs/run_t2': () =>
          json(200, runOf(EXPENSE, { run_id: 'run_t2', status, steps: [] })),
        'POST /demo/runs/run_t2/reject': () => {
          status = 'cancelled';
          return json(200, {
            id: 'apr_2',
            run_id: 'run_t2',
            workflow_id: EXPENSE,
            node_id: 'finance_gate',
            step_seq: 2,
            message: 'Expense of $250',
            status: 'rejected',
            decided_by: 'demo-approver',
            decided_at: '2026-12-08T00:00:01.000Z',
            created_at: '2026-12-08T00:00:00.000Z',
            run_status: 'waiting_approval',
          });
        },
      },
      { stored: true },
    );
    await user.click(await screen.findByRole('button', { name: /run_t2/ }));
    await user.click(await screen.findByRole('button', { name: 'Reject' }));
    await waitFor(() => {
      expect(calls.some((c) => c.method === 'POST' && c.path === '/demo/runs/run_t2/reject')).toBe(
        true,
      );
    });
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Reject' })).not.toBeInTheDocument();
    });
    expect((await screen.findAllByText(/cancelled/i)).length).toBeGreaterThan(0);
    expect(calls.some((c) => c.path.endsWith('/approve'))).toBe(false);
  });

  it('REQ-486: the page drops its runs and offers to join again once the token lapses', async () => {
    let now = Date.parse('2026-12-08T00:00:00.000Z');
    const { visitors } = renderTry(
      {
        'GET /demo/workflows': () => json(200, WORKFLOWS),
        'GET /demo/runs': () =>
          json(200, {
            runs: [
              {
                run_id: 'run_t3',
                workflow_id: EXPENSE,
                status: 'succeeded',
                created_at: '2026-12-08T00:00:00.000Z',
                finished_at: '2026-12-08T00:00:01.000Z',
              },
            ],
          } satisfies DemoRunList),
      },
      { stored: true, now: () => now, expires: '2026-12-08T00:00:10.000Z' },
    );
    expect(await screen.findByRole('button', { name: /run_t3/ })).toBeInTheDocument();
    now += 11_000;
    // The next request reads the token through the store, as the client does.
    expect(visitors.get()).toBeNull();
    expect(await screen.findByRole('button', { name: 'Start the trial' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /run_t3/ })).not.toBeInTheDocument();
    expect(window.sessionStorage.getItem('relay.demo.visitor')).toBeNull();
  });

  it('REQ-486: trial polls back off while failing and slow down while runs only wait', () => {
    expect(trialPoll(RUN_POLL_MS, { status: 'success' }, false)).toBe(RUN_POLL_MS);
    expect(trialPoll(RUN_POLL_MS, { status: 'success' }, true)).toBe(IDLE_POLL_MS);
    expect(trialPoll(RUN_POLL_MS, { status: 'error' }, false)).toBe(RUN_POLL_MS * 4);
    expect(trialPoll(LIST_POLL_MS, { status: 'error' }, true)).toBe(
      Math.min(LIST_POLL_MS * 4, MAX_BACKOFF_MS),
    );
    expect(trialPoll(LIST_POLL_MS, { status: 'pending' }, false)).toBe(LIST_POLL_MS);
  });
});
