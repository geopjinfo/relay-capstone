// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Workflow } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { runOf, workflowFor } from '../support/fixtures.js';
import { renderConsole, renderSignedIn } from '../support/render.js';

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
        versions: [{ version: 1, created_at: '2026-11-28T10:00:00.000Z', serving: true }],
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

  it('REQ-251: a draft can not run, and says to publish first', async () => {
    renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: workflowRoutes({ ...workflowFor(WF), status: 'draft' }),
    });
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

describe('run actions on run detail (signed in)', () => {
  it('REQ-251: a finished run offers Re-run; the same input and original version send only the confirm', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: '#/runs/run_done',
      routes: {
        'GET /runs/run_done': () => json(200, finished),
        'POST /runs/run_done/rerun': () =>
          json(202, {
            run_id: 'run_again',
            status: 'queued',
            rerun_of: 'run_done',
            workflow_version: 1,
          }),
      },
    });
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
        'POST /runs/run_done/rerun': () =>
          json(202, {
            run_id: 'run_b',
            status: 'queued',
            rerun_of: 'run_done',
            workflow_version: 2,
          }),
      },
    });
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
        'POST /runs/run_done/rerun': () => apiError(403, 'forbidden', 'your role cannot re-run'),
      },
    });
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
  });

  it('REQ-251: a run still going offers Cancel run and no Re-run', async () => {
    renderSignedIn({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, runOf(WF)) },
    });
    expect(await screen.findByRole('button', { name: 'Cancel run' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Re-run' })).toBeNull();
  });

  it('REQ-251: a token tab keeps v1 run page, with no Re-run on a finished run', async () => {
    renderConsole({
      hash: '#/runs/run_done',
      routes: { 'GET /runs/run_done': () => json(200, finished) },
    });
    await screen.findByRole('heading', { name: 'Run run_done' });
    expect(screen.queryByRole('button', { name: 'Re-run' })).toBeNull();
  });
});
