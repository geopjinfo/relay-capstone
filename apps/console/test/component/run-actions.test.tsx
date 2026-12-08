// @vitest-environment jsdom
import '../support/dom.js';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { RerunPreview, Workflow } from '@relay/contract';
import { describe, expect, it, vi } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { runOf, workflowFor } from '../support/fixtures.js';
import { openRun, pageHeading, renderConsole, renderSignedIn } from '../support/render.js';

const WF = 'wf_slow_fulfillment';
const posts = (calls: Recorded[]) => calls.filter((c) => c.method === 'POST');

function workflowRoutes(wf: Workflow, extra: Record<string, Responder> = {}) {
  return {
    [`GET /workflows/${WF}`]: () => json(200, wf),
    [`GET /stats/workflows?workflowId=${WF}`]: () =>
      json(200, { from: '2026-11-30T12:00:00Z', to: '2026-12-01T12:00:00Z', workflows: [] }),
    [`GET /workflows/${WF}/versions`]: () =>
      json(200, {
        workflow_id: WF,
        published_version: 1,
        draft_changed: false,
        versions: [
          { version: 1, created_at: '2026-11-28T10:00:00.000Z', serving: true, git: null },
        ],
        next_before: null,
      }),
    [`GET /audit-events?targetType=workflow&targetId=${WF}`]: () =>
      json(200, { events: [], next_cursor: null }),
    ...extra,
  };
}

describe('run now on a workflow page (signed in)', () => {
  it('REQ-251: Run now asks for the input, refuses non-objects before sending, then triggers with an Idempotency-Key and links the run', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: workflowRoutes(workflowFor(WF), {
        [`POST /workflows/${WF}/trigger`]: () =>
          json(202, { run_id: 'run_new_1', status: 'queued' }),
      }),
    });
    await pageHeading(workflowFor(WF).name);
    await user.click(await screen.findByRole('button', { name: 'Run now' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Its steps really run');
    expect(await axeViolations(dialog)).toEqual([]);
    const box = within(dialog).getByRole('textbox', { name: 'Trigger input (a JSON object)' });
    expect(box).toHaveValue('{}');

    await user.clear(box);
    await user.type(box, '[[1]');
    await user.click(within(dialog).getByRole('button', { name: 'Start run' }));
    expect(box).toHaveAccessibleDescription('The input must be a JSON object, like {}.');
    expect(box).toHaveAttribute('aria-invalid', 'true');
    await user.clear(box);
    await user.type(box, '{{"order_id": "A-1"');
    await user.click(within(dialog).getByRole('button', { name: 'Start run' }));
    expect(box).toHaveAccessibleDescription(/^Not valid JSON/);
    expect(posts(calls)).toEqual([]);

    await user.type(box, '}');
    await user.click(within(dialog).getByRole('button', { name: 'Start run' }));
    const link = await screen.findByRole('link', { name: 'Open run run_new_1' });
    expect(link).toHaveAttribute('href', '#/runs/run_new_1');
    await waitFor(() => {
      expect(link.closest('p')).toHaveFocus();
    });
    const [sent] = posts(calls);
    expect(sent?.path).toBe(`/workflows/${WF}/trigger`);
    expect(JSON.parse(sent?.body ?? '')).toEqual({ input: { order_id: 'A-1' } });
    expect(sent?.headers.get('idempotency-key')).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('REQ-251: a send that failed is sent again with the same key; changed input gets a new one', async () => {
    const user = userEvent.setup();
    let n = 0;
    const { calls } = renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: workflowRoutes(workflowFor(WF), {
        [`POST /workflows/${WF}/trigger`]: () => {
          n += 1;
          return n === 1
            ? apiError(409, 'conflict', 'try again')
            : json(202, { run_id: `run_${String(n)}`, status: 'queued' });
        },
      }),
    });
    const start = async () => {
      await pageHeading(workflowFor(WF).name);
      await user.click(await screen.findByRole('button', { name: 'Run now' }));
      await user.click(
        within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Start run' }),
      );
    };
    await start();
    await screen.findByText(/try again/);
    await start();
    await screen.findByRole('link', { name: 'Open run run_2' });
    // A new confirm after a success, with other input, is a new intent.
    await user.click(screen.getByRole('button', { name: 'Run now' }));
    const box = within(await screen.findByRole('alertdialog')).getByRole('textbox');
    await user.clear(box);
    await user.type(box, '{{"x": 1}');
    await user.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Start run' }),
    );
    await screen.findByRole('link', { name: 'Open run run_3' });
    const keys = posts(calls).map((c) => c.headers.get('idempotency-key'));
    expect(keys).toHaveLength(3);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[1]);
  });

  it('REQ-251: Escape closes the Run now confirm, sends nothing and returns focus', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: workflowRoutes(workflowFor(WF)),
    });
    await pageHeading(workflowFor(WF).name);
    const button = await screen.findByRole('button', { name: 'Run now' });
    await user.click(button);
    await screen.findByRole('alertdialog');
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
    expect(button).toHaveFocus();
    expect(posts(calls)).toEqual([]);
  });

  it('REQ-251: a token tab workflow page has no Run now', async () => {
    const { calls } = renderConsole({
      hash: `#/workflows/${WF}`,
      routes: { [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)) },
    });
    await screen.findByRole('heading', { level: 2, name: 'Nodes' });
    expect(screen.queryByRole('button', { name: 'Run now' })).toBeNull();
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([`GET /workflows/${WF}`]);
  });

  it('REQ-251: a draft can not run, and says to publish first', async () => {
    renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: workflowRoutes({ ...workflowFor(WF), status: 'draft' }),
    });
    await pageHeading(workflowFor(WF).name);
    const button = await screen.findByRole('button', { name: 'Run now' });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription("A draft can't run. Publish it first.");
  });

  it('REQ-251: a refused trigger shows the api error and returns focus to Run now', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: workflowRoutes(workflowFor(WF), {
        [`POST /workflows/${WF}/trigger`]: () =>
          apiError(422, 'invalid_request', 'input is missing order_id'),
      }),
    });
    await pageHeading(workflowFor(WF).name);
    const button = await screen.findByRole('button', { name: 'Run now' });
    await user.click(button);
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Start run' }),
    );
    expect(await screen.findByText(/input is missing order_id/)).toBeVisible();
    expect(screen.queryByRole('link', { name: /Open run/ })).toBeNull();
    await waitFor(() => {
      expect(button).toHaveFocus();
    });
  });
});

const finished = runOf(WF, {
  run_id: 'run_done',
  status: 'failed',
  trigger_type: 'manual',
  input: { order_id: 'A-1' },
  finished_at: '2026-11-30T10:00:05.000Z',
  duration_ms: 5000,
  error: { code: 'http_error', message: 'upstream 500' },
});

const previewPath = '/runs/run_done/rerun/preview';
const preview: RerunPreview = {
  already_happened: [{ node_id: 'notify_customer', step_seq: 1 }],
  may_have_happened: [{ node_id: 'send_receipt', step_seq: 2 }],
  could_happen: [{ node_id: 'refund_order' }],
  gates: [{ node_id: 'manager', action: 'ask_again' }],
  may_repeat_up_to: 2,
  idempotency_key_format: '{run_id}:{step_seq}',
};

describe('run actions on run detail (signed in)', () => {
  it('REQ-368: shows side effects, gates and the key caveat before confirmation', async () => {
    const user = userEvent.setup();
    let finishPreview: (response: Response) => void = () => undefined;
    const response = new Promise<Response>((resolve) => {
      finishPreview = resolve;
    });
    const { calls } = renderSignedIn({
      hash: '#/runs/run_done',
      routes: {
        'GET /runs/run_done': () => json(200, finished),
        [`GET ${previewPath}`]: () => response,
      },
    });
    await openRun('run_done');
    await user.click(await screen.findByRole('button', { name: 'Re-run' }));
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(dialog.getByRole('button', { name: 'Re-run' })).toBeDisabled();
    expect(posts(calls)).toEqual([]);
    finishPreview(json(200, preview));
    expect(await dialog.findByText(/May repeat up to 2/)).toBeVisible();
    expect(dialog.getByRole('button', { name: 'Re-run' })).toBeEnabled();
    expect(dialog.getByRole('list', { name: 'Already happened' })).toHaveTextContent(
      'notify_customer',
    );
    expect(dialog.getByRole('list', { name: 'May have happened' })).toHaveTextContent(
      'send_receipt',
    );
    expect(dialog.getByRole('list', { name: 'Could happen' })).toHaveTextContent('refund_order');
    expect(dialog.getByText(/manager.*Ask again/)).toBeVisible();
    expect(dialog.getByText(/not deduplicated against the original run/)).toHaveTextContent(
      '{run_id}:{step_seq}',
    );
    expect(posts(calls)).toEqual([]);
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(posts(calls)).toEqual([]);
  });

  it('REQ-368: refuses confirmation when a fresh preview fails after an earlier success', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: '#/runs/run_done',
      routes: {
        'GET /runs/run_done': () => json(200, finished),
        [`GET ${previewPath}`]: vi
          .fn(() => apiError(403, 'forbidden', 'Preview forbidden'))
          .mockReturnValueOnce(json(200, preview)),
      },
    });
    await openRun('run_done');
    const open = await screen.findByRole('button', { name: 'Re-run' });
    await user.click(open);
    const firstDialog = within(await screen.findByRole('alertdialog'));
    expect(await firstDialog.findByText(/May repeat up to 2/)).toBeVisible();
    await user.click(firstDialog.getByRole('button', { name: 'Cancel' }));
    await user.click(open);
    const dialog = within(await screen.findByRole('alertdialog'));
    expect(dialog.getByRole('button', { name: 'Re-run' })).toBeDisabled();
    expect(await dialog.findByText(/Preview forbidden/)).toBeVisible();
    expect(dialog.getByRole('button', { name: 'Re-run' })).toBeDisabled();
    expect(posts(calls)).toEqual([]);
  });

  it('REQ-368: retries a busy preview after Retry-After and keeps confirmation disabled while waiting', async () => {
    const { calls } = renderSignedIn({
      hash: '#/runs/run_done',
      routes: {
        'GET /runs/run_done': () => json(200, finished),
        [`GET ${previewPath}`]: vi
          .fn(() => json(200, preview))
          .mockReturnValueOnce(apiError(503, 'database_busy', 'Try again', { 'retry-after': '2' })),
      },
    });
    await openRun('run_done');
    const open = await screen.findByRole('button', { name: 'Re-run' });
    const previewCalls = () => calls.filter((call) => call.path === previewPath);
    expect(previewCalls()).toHaveLength(0);

    vi.useFakeTimers();
    try {
      fireEvent.click(open);
      const dialog = within(screen.getByRole('alertdialog'));
      const confirm = dialog.getByRole('button', { name: 'Re-run' });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1999);
      });
      expect(previewCalls()).toHaveLength(1);
      expect(confirm).toBeDisabled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(previewCalls()).toHaveLength(2);
      expect(dialog.getByText(/May repeat up to 2/)).toBeVisible();
      expect(confirm).toBeEnabled();
      expect(posts(calls)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('REQ-251: a finished run offers Re-run; the same input and original version send only the confirm', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: '#/runs/run_done',
      routes: {
        'GET /runs/run_done': () => json(200, finished),
        [`GET ${previewPath}`]: () => json(200, preview),
        'POST /runs/run_done/rerun': () =>
          json(202, {
            run_id: 'run_again',
            status: 'queued',
            rerun_of: 'run_done',
            workflow_version: 1,
          }),
      },
    });
    await openRun('run_done');
    await user.click(await screen.findByRole('button', { name: 'Re-run' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Side effects this run made may happen again.');
    expect(within(dialog).getByRole('radio', { name: 'The version this run used' })).toBeChecked();
    expect(within(dialog).getByRole('radio', { name: 'The same input' })).toBeChecked();
    expect(within(dialog).queryByRole('textbox')).toBeNull();
    expect(await axeViolations(dialog)).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: 'Re-run' }));
    expect(await screen.findByRole('link', { name: 'Open run run_again' })).toHaveAttribute(
      'href',
      '#/runs/run_again',
    );
    const [sent] = posts(calls);
    expect(sent?.path).toBe('/runs/run_done/rerun');
    expect(JSON.parse(sent?.body ?? '')).toEqual({ confirm: true, version: 'original' });
    expect(screen.queryByRole('button', { name: 'Cancel run' })).toBeNull();
  });

  it('REQ-251: an edited input on the version that serves now is sent with both', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: '#/runs/run_done',
      routes: {
        'GET /runs/run_done': () => json(200, finished),
        [`GET ${previewPath}`]: () => json(200, preview),
        'POST /runs/run_done/rerun': () =>
          json(202, {
            run_id: 'run_b',
            status: 'queued',
            rerun_of: 'run_done',
            workflow_version: 2,
          }),
      },
    });
    await openRun('run_done');
    await user.click(await screen.findByRole('button', { name: 'Re-run' }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('radio', { name: 'The version that serves now' }));
    await user.click(within(dialog).getByRole('radio', { name: 'Edit the input' }));
    const box = within(dialog).getByRole('textbox', { name: 'New input (a JSON object)' });
    expect(box).toHaveValue(JSON.stringify({ order_id: 'A-1' }, null, 2));
    await user.clear(box);
    await user.type(box, '{{"order_id": "A-2"}');
    await user.click(within(dialog).getByRole('button', { name: 'Re-run' }));
    await screen.findByRole('link', { name: 'Open run run_b' });
    expect(JSON.parse(posts(calls)[0]?.body ?? '')).toEqual({
      confirm: true,
      version: 'current',
      input: { order_id: 'A-2' },
    });
  });

  it('REQ-251: Cancel in the confirm sends nothing and returns focus to Re-run; a refusal shows its error', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: '#/runs/run_done',
      routes: {
        'GET /runs/run_done': () => json(200, finished),
        [`GET ${previewPath}`]: () => json(200, preview),
        'POST /runs/run_done/rerun': () => apiError(403, 'forbidden', 'your role cannot re-run'),
      },
    });
    await openRun('run_done');
    const button = await screen.findByRole('button', { name: 'Re-run' });
    await user.click(button);
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }),
    );
    await waitFor(() => {
      expect(button).toHaveFocus();
    });
    expect(posts(calls)).toEqual([]);
    await user.click(button);
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Re-run' }),
    );
    expect(await screen.findByText(/your role cannot re-run/)).toBeVisible();
    await waitFor(() => {
      expect(button).toHaveFocus();
    });
  });

  it('REQ-251: after a refusal the confirm reopens with the edits as sent', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: '#/runs/run_done',
      routes: {
        'GET /runs/run_done': () => json(200, finished),
        [`GET ${previewPath}`]: () => json(200, preview),
        'POST /runs/run_done/rerun': () => apiError(422, 'invalid_request', 'bad input'),
      },
    });
    await openRun('run_done');
    await user.click(await screen.findByRole('button', { name: 'Re-run' }));
    let dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('radio', { name: 'The version that serves now' }));
    await user.click(within(dialog).getByRole('radio', { name: 'Edit the input' }));
    const box = within(dialog).getByRole('textbox');
    await user.clear(box);
    await user.type(box, '{{"order_id": "A-9"}');
    await user.click(within(dialog).getByRole('button', { name: 'Re-run' }));
    await screen.findByText(/bad input/);
    await user.click(screen.getByRole('button', { name: 'Re-run' }));
    dialog = await screen.findByRole('alertdialog');
    expect(
      within(dialog).getByRole('radio', { name: 'The version that serves now' }),
    ).toBeChecked();
    expect(within(dialog).getByRole('textbox')).toHaveValue('{"order_id": "A-9"}');
  });

  it('REQ-251: a started re-run moves focus to its announcement and keeps it there', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: '#/runs/run_done',
      routes: {
        'GET /runs/run_done': () => json(200, finished),
        [`GET ${previewPath}`]: () => json(200, preview),
        'POST /runs/run_done/rerun': () =>
          json(202, {
            run_id: 'run_c',
            status: 'queued',
            rerun_of: 'run_done',
            workflow_version: 1,
          }),
      },
    });
    await openRun('run_done');
    await user.click(await screen.findByRole('button', { name: 'Re-run' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Re-run' }),
    );
    const link = await screen.findByRole('link', { name: 'Open run run_c' });
    await waitFor(() => {
      expect(link.closest('p')).toHaveFocus();
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(link.closest('p')).toHaveFocus();
  });

  it('REQ-251: a cancel that ends the run stays announced beside Re-run', async () => {
    const user = userEvent.setup();
    let cancelled = false;
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: {
        'GET /runs/run_1': () =>
          json(
            200,
            cancelled
              ? { ...runOf(WF), status: 'cancelled', finished_at: '2026-11-30T10:00:05.000Z' }
              : runOf(WF),
          ),
        'POST /runs/run_1/cancel': () => {
          cancelled = true;
          return json(200, { run_id: 'run_1', status: 'cancelled' });
        },
      },
    });
    await openRun('run_1');
    await user.click(await screen.findByRole('button', { name: 'Cancel run' }));
    // A signed-in cancel confirms first (REQ-362).
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel run' }),
    );
    expect(await screen.findByText('The run was cancelled.')).toBeVisible();
    expect(await screen.findByRole('button', { name: 'Re-run' })).toBeVisible();
    expect(screen.getByText('The run was cancelled.')).toBeVisible();
  });

  it('REQ-251: a run still going offers Cancel run and no Re-run', async () => {
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, runOf(WF)) },
    });
    await openRun('run_1');
    expect(await screen.findByRole('button', { name: 'Cancel run' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Re-run' })).toBeNull();
  });

  it('REQ-251, REQ-368: a token tab keeps v1 run page and makes no preview call', async () => {
    const { calls } = renderConsole({
      hash: '#/runs/run_done',
      routes: { 'GET /runs/run_done': () => json(200, finished) },
    });
    await screen.findByRole('heading', { name: 'Run run_done' });
    expect(screen.queryByRole('button', { name: 'Re-run' })).toBeNull();
    expect(calls.some((call) => call.path === previewPath)).toBe(false);
  });
});
