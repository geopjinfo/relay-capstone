// @vitest-environment jsdom
import '../support/dom.js';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { followPreferencesFromOtherTabs, savePreference } from '../../src/app/settings.js';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { runOf, stepOf } from '../support/fixtures.js';
import { renderConsole, renderSignedIn } from '../support/render.js';

const T0 = '2026-11-27T10:00:00.000Z';
const T1 = '2026-11-27T10:00:01.000Z';

const run = runOf('wf_slow_fulfillment', {
  status: 'failed',
  steps_executed: 2,
  finished_at: T1,
  duration_ms: 1000,
  input: { order_id: 'o_secret_input' },
  error: { code: 'upstream_http', message: 'order_action answered 503', node_id: 'fulfil' },
  steps: [
    stepOf({
      step_seq: 1,
      node_id: 'triage',
      type: 'ai',
      started_at: T0,
      finished_at: T0,
      duration_ms: 5,
      tokens: { prompt: 3, completion: 1 },
      attempts: [
        {
          kind: 'ai_call',
          call: 1,
          prompt_version: 'p1',
          model_requested: 'mock-small',
          model_returned: 'mock-small',
          messages: [{ role: 'user', content: 'raw prompt words' }],
          raw_text: '{"category":"travel"}',
          validation_errors: [],
          tokens: { prompt: 3, completion: 1 },
          finish_reason: 'stop',
        },
      ],
      output: { category: 'travel' },
    }),
    stepOf({
      step_seq: 2,
      node_id: 'fulfil',
      type: 'order_action',
      status: 'failed',
      attempt: 3,
      started_at: T0,
      finished_at: T1,
      duration_ms: 995,
      idempotency_key: 'run_1:fulfil',
      input: { order_id: 'o_1' },
      output: null,
      error: { code: 'upstream_http', message: 'order_action answered 503', status: 503 },
      attempts: [
        { kind: 'http_call', status: 503, replayed: false, error_code: 'upstream_http' },
        { kind: 'http_call', status: 503, replayed: false, error_code: 'upstream_http' },
      ],
    }),
  ],
});

const routes = { 'GET /runs/run_1': () => json(200, run) };
const inspector = () => screen.getByRole('region', { name: /^Step 2: fulfil/ });
const disclosure = (scope: HTMLElement) =>
  within(scope)
    .getAllByText(/^Technical details/)
    .map((summary) => summary.closest('details'));

afterEach(() => {
  window.localStorage.clear();
  delete document.documentElement.dataset.view;
});

describe('Simple view on the run page (REQ-359)', () => {
  it('REQ-359: the Developer view shows ids, keys and codes in place', async () => {
    renderSignedIn({ hash: '#/runs/run_1?step=2', routes });
    expect(await screen.findByRole('heading', { name: /^Run run_1/, level: 1 })).toBeVisible();
    const step = await screen.findByRole('region', { name: /^Step 2: fulfil/ });
    expect(within(step).getByText('run_1:fulfil')).toBeVisible();
    for (const summary of within(step).getAllByText(/^Technical details/))
      expect(summary).not.toBeVisible();
    expect(within(step).getByRole('note', { name: 'Step error' })).toHaveTextContent(
      'upstream_http: order_action answered 503',
    );
    expect(
      within(step).getByRole('heading', { name: 'Step 2: fulfil (order_action)' }),
    ).toBeVisible();
  });

  it('REQ-359: the Simple view tucks ids, keys, codes and raw JSON behind Technical details', async () => {
    const user = userEvent.setup();
    savePreference('view', 'simple');
    renderSignedIn({ hash: '#/runs/run_1?step=2', routes });
    // The heading renders before the run arrives; the step inspector only once it has.
    const step = await screen.findByRole('region', { name: /^Step 2: fulfil/ });
    expect(screen.getByRole('heading', { name: 'Run', level: 1 })).toBeVisible();
    for (const details of disclosure(document.body)) expect(details).not.toHaveAttribute('open');
    expect(screen.getByText('wf_slow_fulfillment', { selector: 'dd' })).not.toBeVisible();
    expect(screen.queryByRole('group', { name: 'Trigger input as JSON' })).toBeNull();

    expect(within(step).getByRole('heading', { name: 'Step 2: fulfil' })).toBeVisible();
    expect(within(step).getByText('run_1:fulfil')).not.toBeVisible();
    expect(within(step).getByText('3', { selector: 'dd' })).not.toBeVisible();
    expect(within(step).getByRole('note', { name: 'Step error' })).toHaveTextContent(
      'order_action answered 503',
    );
    expect(within(step).getByText('upstream_http', { selector: 'dd' })).not.toBeVisible();

    await user.click(within(step).getByRole('tab', { name: 'Input and output' }));
    // The fields stay in plain sight (REQ-360); only the raw JSON is Developer only.
    expect(within(step).getByRole('group', { name: 'Input of step 2' })).toBeVisible();
    expect(within(step).queryByRole('tab', { name: 'JSON' })).toBeNull();
    await user.click(within(step).getByRole('tab', { name: 'Attempts' }));
    const table = within(step).getByRole('table', { name: 'Send attempts' });
    expect(table).not.toBeVisible();
    expect(within(step).getByText('2 attempts.')).toBeVisible();
    const attempts = table.closest('details');
    if (attempts === null) throw new Error('the attempts sit outside a disclosure');
    await user.click(within(attempts).getByText(/^Technical details/));
    expect(table).toBeVisible();
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-359: a model call’s raw text sits behind Technical details in the Simple view', async () => {
    const user = userEvent.setup();
    savePreference('view', 'simple');
    renderSignedIn({ hash: '#/runs/run_1?step=1', routes });
    const step = await screen.findByRole('region', { name: /^Step 1: triage/ });
    await user.click(within(step).getByRole('tab', { name: 'AI' }));
    expect(within(step).getByText(/Tokens:/)).toBeVisible();
    expect(within(step).getByText('Raw model text:')).not.toBeVisible();
  });
});

describe('Shift+D (REQ-359)', () => {
  it('REQ-359: Shift+D switches the open page between views and announces it', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: '#/runs/run_1?step=2', routes });
    const step = await screen.findByRole('region', { name: /^Step 2: fulfil/ });
    expect(within(step).getByText('run_1:fulfil')).toBeVisible();
    await user.keyboard('{Shift>}D{/Shift}');
    expect(document.documentElement).toHaveAttribute('data-view', 'simple');
    expect(window.localStorage.getItem('relay.appearance.view')).toBe('simple');
    expect(within(inspector()).getByText('run_1:fulfil')).not.toBeVisible();
    const said = (text: string) =>
      screen.findByText(text, { selector: '[aria-live] *, [aria-live]' });
    expect(await said('Simple view')).toBeInTheDocument();
    await user.keyboard('{Shift>}D{/Shift}');
    expect(document.documentElement).toHaveAttribute('data-view', 'developer');
    expect(within(inspector()).getByText('run_1:fulfil')).toBeVisible();
    // A quick second switch is said at once, not held back by the announcer's 5 s gap.
    expect(await said('Developer view')).toBeInTheDocument();
  });

  it('REQ-359: switching views keeps focus on the control the reader is on', async () => {
    const user = userEvent.setup();
    savePreference('view', 'simple');
    renderSignedIn({ hash: '#/runs/run_1?step=2', routes });
    const summary = await screen.findByText('Definition snapshot', { selector: 'summary' });
    const outer = summary.parentElement?.parentElement?.closest('details');
    if (outer == null) throw new Error('the definition snapshot sits outside Technical details');
    await user.click(within(outer).getByText(/^Technical details/));
    await user.click(summary);
    expect(summary.closest('details')).toHaveAttribute('open');
    expect(summary).toHaveFocus();
    await user.keyboard('{Shift>}D{/Shift}');
    expect(document.documentElement).toHaveAttribute('data-view', 'developer');
    // Same node, still focused and still open: switching didn't remount it.
    expect(summary).toHaveFocus();
    expect(summary.closest('details')).toHaveAttribute('open');
    expect(summary).toBeVisible();
  });

  it('REQ-359: an open run page follows a view chosen in another tab', async () => {
    renderSignedIn({ hash: '#/runs/run_1?step=2', routes });
    const step = await screen.findByRole('region', { name: /^Step 2: fulfil/ });
    expect(within(step).getByText('run_1:fulfil')).toBeVisible();
    const stop = followPreferencesFromOtherTabs(window);
    try {
      window.localStorage.setItem('relay.appearance.view', 'simple');
      act(() => {
        window.dispatchEvent(
          new StorageEvent('storage', { key: 'relay.appearance.view', newValue: 'simple' }),
        );
      });
      expect(within(step).getByText('run_1:fulfil')).not.toBeVisible();
      expect(screen.getByRole('heading', { name: 'Run', level: 1 })).toBeVisible();
    } finally {
      stop();
    }
  });

  it('REQ-359: typing a capital D in a field does not switch the view', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: '#/settings/appearance' });
    await screen.findByLabelText('View');
    const field = document.createElement('input');
    document.body.append(field);
    await user.click(field);
    await user.keyboard('{Shift>}D{/Shift}');
    expect(document.documentElement).not.toHaveAttribute('data-view', 'simple');
    field.remove();
  });

  it('REQ-359: the Appearance select follows Shift+D', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: '#/settings/appearance' });
    const view = await screen.findByLabelText('View');
    expect(view).toHaveValue('developer');
    await act(async () => {
      await user.keyboard('{Shift>}D{/Shift}');
    });
    expect(view).toHaveValue('simple');
  });

  it('REQ-359: a token tab neither listens for Shift+D nor changes v1’s run page', async () => {
    const user = userEvent.setup();
    savePreference('view', 'simple');
    renderConsole({ hash: '#/runs/run_1?step=2', routes });
    expect(await screen.findByRole('heading', { name: 'Run run_1', level: 1 })).toBeVisible();
    expect(screen.queryByText(/Technical details/)).not.toBeInTheDocument();
    await user.keyboard('{Shift>}D{/Shift}');
    expect(document.documentElement).toHaveAttribute('data-view', 'simple');
  });
});
