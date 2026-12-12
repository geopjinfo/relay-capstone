// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { onlineManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { WorkflowDefinition, type CatalogNode, type ValidateResponse } from '@relay/contract';
import { toggleView } from '../../src/app/view.js';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';
const workflow = workflowFor(WF);
const REFUND = workflow.definition.nodes.findIndex((n) => n.id === 'issue_refund');

function entry(type: string, properties: Record<string, unknown>, name: string): CatalogNode {
  return {
    type,
    source: 'pack',
    description: null,
    side_effect: false,
    requires_approval: false,
    branches: [],
    params_schema: { type: 'object', properties, required: [], additionalProperties: false },
    templatable: [],
    output_schema: null,
    output_schema_param: null,
    ui: { name, description: `${name}.`, icon: 'box', category: 'app', fields: {} },
  };
}
const CATALOG = {
  nodes: [
    entry('order_action', { action: { type: 'string' }, order_id: { type: 'string' } }, 'Act'),
    entry('approval', { message: { type: 'string' } }, 'Ask for approval'),
    entry('notify', { message: { type: 'string' } }, 'Send a message'),
  ],
  triggers: [],
};

const CLEAN: ValidateResponse = { valid: true, errors: [], warnings: [], lint: [] };
const ACTION_ERROR: ValidateResponse = {
  ...CLEAN,
  valid: false,
  errors: [
    {
      code: 'invalid_param',
      path: `nodes.${String(REFUND)}.params.action`,
      node_id: 'issue_refund',
      field: 'action',
      message: 'action must be refund or replacement',
    },
  ],
};
const PATH_WARNING: ValidateResponse = {
  ...CLEAN,
  warnings: [
    {
      code: 'approval_path_missing',
      path: `nodes.${String(REFUND)}`,
      node_id: 'issue_refund',
      field: null,
      message: '"issue_refund" can be reached with no approval node before it',
      path_node_ids: ['classify', 'route', 'refund_gate', 'issue_refund'],
    },
  ],
  lint: [
    {
      code: 'unreachable_node',
      path: 'nodes.5',
      node_id: null,
      field: null,
      message: 'never runs',
    },
  ],
};

const bodyOf = (call: Recorded | undefined): WorkflowDefinition => {
  if (call?.body == null) throw new Error('no body');
  return WorkflowDefinition.parse(JSON.parse(call.body));
};
const ids = (call: Recorded | undefined) => bodyOf(call).nodes.map((n) => n.id);

async function openBuilder(
  validate: Responder,
  extra: Record<string, Responder> = {},
  definition: WorkflowDefinition = workflow.definition,
) {
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      [`GET /workflows/${WF}`]: () => json(200, { ...workflow, definition }),
      'GET /catalog': () => json(200, CATALOG),
      'POST /workflows/validate': validate,
      ...extra,
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  const validations = () => view.calls.filter((c) => c.path === '/workflows/validate');
  return { ...view, canvas, validations, user: userEvent.setup() };
}

function card(canvas: HTMLElement, id: string): HTMLElement {
  const found = canvas.querySelector(`[data-id="${id}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`no card ${id}`);
  return found;
}

const issues = () => screen.getByRole('region', { name: 'Issues' });

// The cost ledger on, with the breakdown read answered by `breakdown`; the clock is pinned to NOW.
const NOW = Date.parse('2026-12-09T12:00:00.000Z');
const BREAKDOWN = `/stats/ai-spend/breakdown?${new URLSearchParams({
  from: new Date(NOW - 30 * 86_400_000).toISOString(),
  workflowId: WF,
}).toString()}`;
const PRICED =
  "About $0.002 at most, each call at this workflow's average booked call over the last 30 days.";
const NO_LEDGER = "Unknown: the cost ledger couldn't be read.";
const ZERO_TOKENS = { prompt_tokens: 0, completion_tokens: 0, unpriced_calls: 0, cache_hits: 0 };
const SPEND = {
  from: '2026-11-09T00:00:00.000Z',
  to: '2026-12-09T00:00:00.000Z',
  total: { calls: 4, cost_micros: '4000', ...ZERO_TOKENS },
  models: [],
  nodes: [{ workflow_id: WF, node_id: 'classify', calls: 4, cost_micros: '4000', ...ZERO_TOKENS }],
  days: [],
};
function ledgerOn(breakdown: Responder): Record<string, Responder> {
  return {
    'GET /ops/flags': () =>
      json(200, {
        profile: 'production',
        flags: [
          {
            name: 'RELAY_COST_LEDGER',
            value: true,
            source: 'env',
            graded: 'forced_off',
            description: 'ledger',
          },
        ],
      }),
    [`GET ${BREAKDOWN}`]: breakdown,
  };
}
const publishDialog = () => screen.findByRole('alertdialog', { name: 'Publish workflow' });
async function cancelPublish(user: ReturnType<typeof userEvent.setup>) {
  await user.click(within(await publishDialog()).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => {
    expect(screen.queryByRole('alertdialog', { name: 'Publish workflow' })).toBeNull();
  });
}
const breakdownsIn = (calls: Recorded[]) =>
  calls.filter((c) => c.path.startsWith('/stats/ai-spend/breakdown'));

async function deleteStep(user: ReturnType<typeof userEvent.setup>, canvas: HTMLElement) {
  card(canvas, 'notify_support').focus();
  await user.keyboard('{Enter}');
  await user.click(screen.getByRole('button', { name: 'Delete step' }));
}

describe('builder checks and publish', () => {
  it('REQ-323: checks the definition 400 ms after the last edit and drops a check in flight', async () => {
    let first = true;
    const { canvas, user, validations } = await openBuilder(() => {
      if (!first) return json(200, CLEAN);
      first = false;
      // The first check never answers on its own; only the next edit's abort ends it.
      return new Promise<Response>(() => undefined);
    });
    await waitFor(() => {
      expect(validations()).toHaveLength(1);
    });
    expect(ids(validations()[0])).toContain('notify_support');
    const started = Date.now();
    await deleteStep(user, canvas);
    await waitFor(() => {
      expect(validations()).toHaveLength(2);
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(350);
    expect(validations()[0]?.signal?.aborted).toBe(true);
    expect(ids(validations()[1])).not.toContain('notify_support');
    expect(await within(issues()).findByText('No issues found.')).toBeInTheDocument();
  });

  it('REQ-323: undo back to a checked definition reads the cached answer, no new request', async () => {
    const { canvas, user, validations } = await openBuilder(() => json(200, CLEAN));
    await within(issues()).findByText('No issues found.');
    await deleteStep(user, canvas);
    await waitFor(() => {
      expect(validations()).toHaveLength(2);
    });
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(validations()).toHaveLength(2);
    expect(within(issues()).getByText('No issues found.')).toBeInTheDocument();
  });

  it('REQ-323: a check that fails holds publish and offers to check again', async () => {
    let fail = true;
    const { user, validations } = await openBuilder(() =>
      fail ? apiError(500, 'internal', 'boom') : json(200, CLEAN),
    );
    expect(await within(issues()).findByText("The last check didn't run.")).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Publish…' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Publish workflow' });
    expect(within(dialog).getByRole('button', { name: 'Publish' })).toBeDisabled();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    fail = false;
    await user.click(within(issues()).getByRole('button', { name: 'Check again' }));
    expect(await within(issues()).findByText('No issues found.')).toBeInTheDocument();
    expect(validations()).toHaveLength(2);
  });

  it('REQ-323: errors pin to the card, its accessible name and the field they name', async () => {
    const { canvas, user } = await openBuilder(() => json(200, ACTION_ERROR));
    await waitFor(() => {
      expect(card(canvas, 'issue_refund')).toHaveTextContent('1 to fix');
    });
    expect(
      within(canvas).getByRole('group', { name: /^issue_refund, .*1 to fix$/ }),
    ).toBeInTheDocument();
    card(canvas, 'issue_refund').focus();
    await user.keyboard('{Enter}');
    const field = await screen.findByRole('textbox', { name: 'action' });
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(field).toHaveAccessibleDescription(/To fix: action must be refund or replacement/);
    expect(within(issues()).getByText('1 to fix before publishing.')).toBeInTheDocument();
  });

  it('REQ-323: findings off the drawn fields are listed under the form', async () => {
    const { canvas, user } = await openBuilder(() =>
      json(200, {
        ...CLEAN,
        valid: false,
        errors: [
          {
            code: 'unknown_param',
            path: `nodes.${String(REFUND)}.params.amount_usd`,
            node_id: 'issue_refund',
            field: 'amount_usd',
            message: 'amount_usd is not a param of this step',
          },
          {
            code: 'unknown_node',
            path: `nodes.${String(REFUND)}.next`,
            node_id: 'issue_refund',
            field: 'next',
            message: 'next names no step',
          },
        ],
      }),
    );
    await waitFor(() => {
      expect(card(canvas, 'issue_refund')).toHaveTextContent('2 to fix');
    });
    card(canvas, 'issue_refund').focus();
    await user.keyboard('{Enter}');
    const list = await screen.findByRole('region', { name: 'Issues on this step' });
    expect(list).toHaveTextContent('To fix: amount_usd is not a param of this step (amount_usd)');
    expect(list).toHaveTextContent('To fix: next names no step (next)');
  });

  it('REQ-323: the Issues drawer groups findings and takes you to a step', async () => {
    const { user } = await openBuilder(() =>
      json(200, { ...PATH_WARNING, errors: ACTION_ERROR.errors, valid: false }),
    );
    const show = await within(issues()).findByRole('button', { name: 'Show issues (3)' });
    await user.click(show);
    expect(within(issues()).getByRole('heading', { name: 'Blocks publish (1)' })).toBeVisible();
    expect(
      within(issues()).getByRole('heading', { name: 'Publish allows these, but check them (1)' }),
    ).toBeVisible();
    expect(within(issues()).getByRole('heading', { name: 'Suggestions (1)' })).toBeVisible();
    const [toStep] = within(issues()).getAllByRole('button', { name: 'Show step issue_refund' });
    if (toStep === undefined) throw new Error('no Show step button');
    await user.click(toStep);
    expect(screen.getByRole('heading', { name: 'Step issue_refund' })).toHaveFocus();
    expect(await axeViolations(issues())).toEqual([]);
  });

  it('REQ-323: an approval-path warning shows its run and adds an approval as one undo step', async () => {
    const { canvas, user } = await openBuilder(() => json(200, PATH_WARNING));
    await user.click(await within(issues()).findByRole('button', { name: 'Show issues (2)' }));
    const showPath = within(issues()).getByRole('button', { name: 'Show the path' });
    await user.click(showPath);
    expect(showPath).toHaveAttribute('aria-pressed', 'true');
    for (const id of ['classify', 'route', 'refund_gate', 'issue_refund'])
      expect(card(canvas, id).querySelector('.graph-card')).toHaveAttribute('data-on-path', 'true');
    expect(card(canvas, 'notify_support').querySelector('.graph-card')).not.toHaveAttribute(
      'data-on-path',
    );
    await user.click(
      within(issues()).getByRole('button', { name: 'Add an approval before issue_refund' }),
    );
    await waitFor(() => {
      expect(card(canvas, 'approval')).toBeInTheDocument();
    });
    expect(screen.getByRole('status')).toHaveTextContent('Added approval before issue_refund.');
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Step approval' })).toHaveFocus();
    });
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(canvas.querySelector('[data-id="approval"]')).toBeNull();
    });
  });

  it('REQ-373: the publish dialog estimates the most one run can take, before anything is sent', async () => {
    const { user, calls } = await openBuilder(() => json(200, CLEAN));
    await user.click(await screen.findByRole('button', { name: 'Publish…' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Publish workflow' });
    const estimate = within(dialog).getByRole('region', { name: 'The most one run can take' });
    const rows = Object.fromEntries(
      within(estimate)
        .getAllByRole('term')
        .map((dt) => [dt.textContent, dt.nextElementSibling?.textContent]),
    );
    expect(rows['AI calls']).toBe('Up to 2 calls: 1 AI step, each with one repair.');
    expect(rows['Approvals']).toBe('Up to 1 approval, each waiting for a person.');
    expect(rows['Delays']).toBe('None.');
    expect(rows['Steps']).toBe('Up to 5 (the cap is 50).');
    expect(rows['Caps']).toBe(
      '50 steps. Recorded, not enforced yet: 5 min to finish, 10,000 AI tokens.',
    );
    expect(calls.some((c) => c.method !== 'GET' && c.path !== '/workflows/validate')).toBe(false);
  });

  it('REQ-373: the dialog caps the estimate at the step ceiling the api reports in its flags', async () => {
    const { user } = await openBuilder(() => json(200, CLEAN), {
      'GET /ops/flags': () => json(200, { profile: 'production', flags: [], step_ceiling: 3 }),
    });
    await user.click(await screen.findByRole('button', { name: 'Publish…' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Publish workflow' });
    const estimate = within(dialog).getByRole('region', { name: 'The most one run can take' });
    const rows = Object.fromEntries(
      within(estimate)
        .getAllByRole('term')
        .map((dt) => [dt.textContent, dt.nextElementSibling?.textContent]),
    );
    expect(rows['Steps']).toBe(
      'The longest path is longer than the step cap of 3, so a run that takes it fails at the cap.',
    );
    expect(rows['Caps']).toMatch(
      /^3 steps \(the lowest ceiling of the api and its live workers; the workflow sets 50\)\./,
    );
  });

  it("REQ-373: with the cost ledger on, the dialog prices AI calls from this workflow's last 30 days", async () => {
    const totals = { prompt_tokens: 0, completion_tokens: 0, unpriced_calls: 0, cache_hits: 0 };
    const now = Date.parse('2026-12-09T12:00:00.000Z');
    const from = new Date(now - 30 * 86_400_000).toISOString();
    const path = `/stats/ai-spend/breakdown?${new URLSearchParams({ from, workflowId: WF }).toString()}`;
    let down = false;
    const { user, calls } = await openBuilder(() => json(200, CLEAN), {
      'GET /ops/flags': () =>
        json(200, {
          profile: 'production',
          flags: [
            {
              name: 'RELAY_COST_LEDGER',
              value: true,
              source: 'env',
              graded: 'forced_off',
              description: 'ledger',
            },
          ],
        }),
      [`GET ${path}`]: () =>
        down
          ? apiError(503, 'unavailable', 'down')
          : json(200, {
              from: '2026-11-09T00:00:00.000Z',
              to: '2026-12-09T00:00:00.000Z',
              total: { calls: 4, cost_micros: '4000', ...totals },
              models: [],
              nodes: [
                { workflow_id: WF, node_id: 'classify', calls: 4, cost_micros: '4000', ...totals },
              ],
              days: [],
            }),
    });
    const breakdowns = () => calls.filter((c) => c.path.startsWith('/stats/ai-spend/breakdown'));
    const publish = await screen.findByRole('button', { name: 'Publish…' });
    // Closed, the dialog reads nothing.
    expect(breakdowns()).toHaveLength(0);
    // The window ends at the read; pin the clock so the read's path is known.
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      await user.click(publish);
      const dialog = await screen.findByRole('alertdialog', { name: 'Publish workflow' });
      const estimate = within(dialog).getByRole('region', { name: 'The most one run can take' });
      expect(
        await within(estimate).findByText(
          "About $0.002 at most, each call at this workflow's average booked call over the last 30 days.",
        ),
      ).toBeVisible();
    } finally {
      clock.mockRestore();
    }
    expect(breakdowns().map((c) => c.path)).toEqual([path]);

    // Closed again, nothing is read; the next opening reads once more, and a failed read says
    // so rather than showing the last opening's price.
    await user.click(
      within(screen.getByRole('alertdialog', { name: 'Publish workflow' })).getByRole('button', {
        name: 'Cancel',
      }),
    );
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog', { name: 'Publish workflow' })).toBeNull();
    });
    expect(breakdowns()).toHaveLength(1);
    down = true;
    const again = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      await user.click(publish);
      const dialog = await screen.findByRole('alertdialog', { name: 'Publish workflow' });
      expect(
        await within(dialog).findByText("Unknown: the cost ledger couldn't be read."),
      ).toBeVisible();
    } finally {
      again.mockRestore();
    }
    expect(breakdowns()).toHaveLength(2);
  });

  it("REQ-373: an opening while offline waits for its own read, not the last opening's price", async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      const { user, calls } = await openBuilder(
        () => json(200, CLEAN),
        ledgerOn(() => json(200, SPEND)),
      );
      const publish = await screen.findByRole('button', { name: 'Publish…' });
      await user.click(publish);
      expect(await within(await publishDialog()).findByText(PRICED)).toBeVisible();
      await cancelPublish(user);

      // Offline, TanStack pauses the read instead of fetching it.
      onlineManager.setOnline(false);
      await user.click(publish);
      const dialog = await publishDialog();
      expect(within(dialog).getByText("Reading what this workflow's AI calls cost…")).toBeVisible();
      expect(within(dialog).queryByText(PRICED)).toBeNull();
      expect(breakdownsIn(calls)).toHaveLength(1);

      onlineManager.setOnline(true);
      expect(await within(dialog).findByText(PRICED)).toBeVisible();
      expect(breakdownsIn(calls)).toHaveLength(2);
    } finally {
      onlineManager.setOnline(true);
      clock.mockRestore();
    }
  });

  it('REQ-373: closing the dialog cancels its read, so the next opening reads again', async () => {
    let release: (() => void) | undefined;
    let reads = 0;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    try {
      const { user, calls } = await openBuilder(
        () => json(200, CLEAN),
        ledgerOn(() => {
          reads += 1;
          if (reads > 1) return apiError(503, 'unavailable', 'down');
          return new Promise<Response>((resolve) => {
            release = () => {
              resolve(json(200, SPEND));
            };
          });
        }),
      );
      const publish = await screen.findByRole('button', { name: 'Publish…' });
      await user.click(publish);
      await within(await publishDialog()).findByText("Reading what this workflow's AI calls cost…");
      expect(breakdownsIn(calls)).toHaveLength(1);
      expect(breakdownsIn(calls)[0]?.signal?.aborted).toBe(false);
      await cancelPublish(user);
      expect(breakdownsIn(calls)[0]?.signal?.aborted).toBe(true);

      await user.click(publish);
      const dialog = await publishDialog();
      expect(await within(dialog).findByText(NO_LEDGER)).toBeVisible();
      expect(breakdownsIn(calls)).toHaveLength(2);
      // The first read answering late changes nothing on screen.
      release?.();
      await Promise.resolve();
      expect(within(dialog).getByText(NO_LEDGER)).toBeVisible();
      expect(within(dialog).queryByText(PRICED)).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it('REQ-373: an AI step no path reaches makes no breakdown read', async () => {
    const { user, calls } = await openBuilder(
      () => json(200, CLEAN),
      ledgerOn(() => json(200, SPEND)),
      { ...workflow.definition, entry: 'route' },
    );
    await user.click(await screen.findByRole('button', { name: 'Publish…' }));
    const estimate = within(await publishDialog()).getByRole('region', {
      name: 'The most one run can take',
    });
    expect(within(estimate).getByText('AI calls').nextElementSibling?.textContent).toBe('None.');
    expect(within(estimate).getByText('AI cost').nextElementSibling?.textContent).toBe('None.');
    expect(breakdownsIn(calls)).toHaveLength(0);
  });

  it('REQ-373: a workflow with no AI step makes zero breakdown reads', async () => {
    const definition = workflow.definition;
    const { user, calls } = await openBuilder(
      () => json(200, CLEAN),
      ledgerOn(() => json(200, SPEND)),
      { ...definition, entry: 'route', nodes: definition.nodes.filter((n) => n.type !== 'ai') },
    );
    await user.click(await screen.findByRole('button', { name: 'Publish…' }));
    const estimate = within(await publishDialog()).getByRole('region', {
      name: 'The most one run can take',
    });
    expect(within(estimate).getByText('AI cost').nextElementSibling?.textContent).toBe('None.');
    expect(within(estimate).getByText('AI calls').nextElementSibling?.textContent).toBe('None.');
    expect(breakdownsIn(calls)).toHaveLength(0);
  });

  it('REQ-323: the publish dialog refuses while errors stand and lists them', async () => {
    const { user, calls } = await openBuilder(() => json(200, ACTION_ERROR));
    await within(issues()).findByText('1 to fix before publishing.');
    await user.click(screen.getByRole('button', { name: 'Publish…' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Publish workflow' });
    expect(within(dialog).getByText('Fix the issues that block publish first.')).toBeVisible();
    expect(
      within(dialog).getByText(
        /action must be refund or replacement \(Step issue_refund · action\)/,
      ),
    ).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Publish' })).toBeDisabled();
    expect(calls.some((c) => c.method !== 'GET' && c.path !== '/workflows/validate')).toBe(false);
  });

  it('REQ-323: publish waits while the latest edit is still being checked', async () => {
    let answered = false;
    const { canvas, user } = await openBuilder(() => {
      if (answered) return new Promise<Response>(() => undefined);
      answered = true;
      return json(200, ACTION_ERROR);
    });
    await within(issues()).findByText('1 to fix before publishing.');
    await deleteStep(user, canvas);
    // The edit's check never answers, so the answer on screen stays the previous definition's.
    await user.click(screen.getByRole('button', { name: 'Publish…' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Publish workflow' });
    expect(within(dialog).getByText('Checking the latest edit…')).toBeVisible();
    expect(within(dialog).queryByRole('region', { name: 'Blocks publish' })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Publish' })).toBeDisabled();
  });

  it('REQ-323: publishing an edit shows warnings, the diff and the narration, then saves and publishes', async () => {
    const published = { ...workflow, status: 'published' };
    const { canvas, user, calls, validations } = await openBuilder(() => json(200, PATH_WARNING), {
      [`PUT /workflows/${WF}`]: (call) =>
        json(200, { ...workflow, status: 'draft', definition: bodyOf(call) }),
      [`POST /workflows/${WF}/publish`]: () => json(200, published),
    });
    await deleteStep(user, canvas);
    await waitFor(() => {
      expect(validations()).toHaveLength(2);
    });
    await within(issues()).findByText('2 to check.');
    await user.click(screen.getByRole('button', { name: 'Publish…' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Publish workflow' });
    expect(within(dialog).getByRole('region', { name: 'Warnings' })).toHaveTextContent(
      'can be reached with no approval node before it',
    );
    expect(within(dialog).getByText(/1 suggestion in the Issues list/)).toBeVisible();
    const diff = within(dialog).getByRole('table', { name: /Changes since the saved definition/ });
    expect(within(diff).getByRole('rowheader', { name: /^nodes\.route\.on_false/ })).toBeVisible();
    expect(
      within(diff).getAllByRole('rowheader', { name: /^nodes\.notify_support\./ }),
    ).not.toHaveLength(0);
    expect(
      within(dialog).getByRole('heading', {
        level: 3,
        name: 'What the published workflow will do',
      }),
    ).toBeVisible();
    expect(await axeViolations(dialog)).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: 'Publish' }));
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
    expect(screen.getByRole('status')).toHaveTextContent('Published.');
    const writes = calls.filter((c) => c.method !== 'GET' && c.path !== '/workflows/validate');
    expect(writes.map((c) => `${c.method} ${c.path}`)).toEqual([
      `PUT /workflows/${WF}`,
      `POST /workflows/${WF}/publish`,
    ]);
    expect(ids(writes[0])).not.toContain('notify_support');
  });

  it('REQ-359: the Simple view keeps the publish diff behind Technical details, and the toast says what publishing changed', async () => {
    const { canvas, user, validations } = await openBuilder(() => json(200, CLEAN), {
      [`PUT /workflows/${WF}`]: (call) =>
        json(200, { ...workflow, status: 'draft', definition: bodyOf(call) }),
      [`POST /workflows/${WF}/publish`]: () => json(200, { ...workflow, status: 'published' }),
    });
    act(() => {
      if (toggleView() !== 'simple') toggleView();
    });
    try {
      await deleteStep(user, canvas);
      await waitFor(() => {
        expect(validations()).toHaveLength(2);
      });
      await user.click(screen.getByRole('button', { name: 'Publish…' }));
      const dialog = await screen.findByRole('alertdialog', { name: 'Publish workflow' });
      const diff = within(dialog).getByRole('table', {
        name: /Changes since the saved definition/,
        hidden: true,
      });
      expect(diff).not.toBeVisible();
      const more = within(dialog).getByText('Technical details', { exact: false });
      expect(more.tagName).toBe('SUMMARY');
      await user.click(more);
      expect(diff).toBeVisible();
      await user.click(within(dialog).getByRole('button', { name: 'Publish' }));
      await waitFor(() => {
        expect(screen.queryByRole('alertdialog')).toBeNull();
      });
      expect(screen.getByRole('status')).toHaveTextContent(
        'Published. New runs from triggers and hooks use this version; runs already started keep the one they began with.',
      );
    } finally {
      act(() => {
        if (toggleView() !== 'developer') toggleView();
      });
    }
  });

  it('REQ-323: without server checks publish still goes ahead, and an unchanged draft only publishes', async () => {
    const { user, calls } = await openBuilder(() => apiError(404, 'not_found', 'no route'), {
      [`POST /workflows/${WF}/publish`]: () => json(200, workflow),
    });
    expect(
      await within(issues()).findByText(/This server doesn't offer checks while you edit/),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Publish…' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Publish workflow' });
    expect(within(dialog).getByText('No changes since the saved definition.')).toBeVisible();
    await user.click(within(dialog).getByRole('button', { name: 'Publish' }));
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
    const writes = calls.filter((c) => c.method !== 'GET' && c.path !== '/workflows/validate');
    expect(writes.map((c) => `${c.method} ${c.path}`)).toEqual([`POST /workflows/${WF}/publish`]);
  });

  it('REQ-323: a refused publish after the save says the edits are kept as the draft', async () => {
    const { canvas, user, validations, calls } = await openBuilder(() => json(200, CLEAN), {
      [`PUT /workflows/${WF}`]: () => json(200, { ...workflow, status: 'draft' }),
      [`POST /workflows/${WF}/publish`]: () =>
        apiError(409, 'conflict', 'The workflow changed while publishing.'),
    });
    await deleteStep(user, canvas);
    await waitFor(() => {
      expect(validations()).toHaveLength(2);
    });
    await within(issues()).findByText('No issues found.');
    const publishes = () => calls.filter((c) => c.path === `/workflows/${WF}/publish`).length;
    await user.click(screen.getByRole('button', { name: 'Publish…' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Publish workflow' });
    await user.click(within(dialog).getByRole('button', { name: 'Publish' }));
    expect(
      await within(dialog).findByText(
        /Your edits are saved as the draft, but they aren't published\. Until a publish succeeds, this workflow is a draft and refuses triggers and hooks\./,
      ),
    ).toBeVisible();
    // The save now is the baseline, so trying again only publishes, and still says it's a draft.
    expect(within(dialog).getByText('No changes since the saved definition.')).toBeVisible();
    await user.click(within(dialog).getByRole('button', { name: 'Publish' }));
    await waitFor(() => {
      expect(publishes()).toBe(2);
    });
    expect(
      await within(dialog).findByText(/this workflow is a draft and refuses triggers and hooks/),
    ).toBeVisible();
  });
});
