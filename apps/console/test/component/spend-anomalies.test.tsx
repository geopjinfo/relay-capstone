// @vitest-environment jsdom
import '../support/dom.js';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AiSpend, AiSpendAnomaly, AiSpendForecast } from '@relay/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { renderConsole, renderSignedIn, TEST_SESSION } from '../support/render.js';

const NOW = new Date('2026-11-20T10:00:00.000Z');
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const flag = (name: string, value: boolean) => ({
  name,
  value,
  source: 'env',
  graded: 'forced_off',
  description: name,
});
const flags = (anomalies: boolean, profile = 'production'): Response =>
  json(200, {
    profile,
    flags: [flag('RELAY_COST_LEDGER', true), flag('RELAY_SPEND_ANOMALIES', anomalies)],
  });

const id = (n: number): string => `san_${n.toString(16).padStart(32, '0')}`;
const anomaly = (n: number, over: Partial<AiSpendAnomaly> = {}): AiSpendAnomaly => ({
  id: id(n),
  subject_kind: 'workflow',
  subject: `wf_${String(n)}`,
  day: '2026-11-19',
  metric: 'daily_spend',
  value_micros: '12000000',
  median_micros: '2000000',
  score: 8.4,
  driver: 'more_runs',
  factors: { runs: 5.5 },
  created_at: '2026-11-20T00:01:00.000Z',
  acknowledged_at: null,
  acknowledged_by: null,
  ...over,
});
const open = anomaly(1);
const perRun = anomaly(2, {
  subject_kind: 'model',
  subject: 'gpt-big',
  metric: 'cost_per_run',
  value_micros: '400000',
  median_micros: '100000',
  driver: 'pricier_model',
  day: '2026-11-18',
});
const seen = anomaly(3, {
  driver: 'repair_calls',
  acknowledged_at: '2026-11-20T08:00:00.000Z',
  // The api stores the member's user id; the page names the person from the roster.
  acknowledged_by: 'usr_viewer',
});

const LIST = 'GET /ai/spend-anomalies';
const ACK = (n: number) => `POST /ai/spend-anomalies/${id(n)}/acknowledge`;
const listCalls = (calls: Recorded[]) => calls.filter((c) => c.path === '/ai/spend-anomalies');

const forecast: AiSpendForecast = {
  as_of: NOW.toISOString(),
  month_start: '2026-11-01',
  month_end: '2026-11-30',
  history_days: 3,
  total: {
    month_to_date_micros: '0',
    projected_micros: null,
    low_micros: null,
    high_micros: null,
  },
  workflows: [],
  models: [],
  budgets: [],
};
const noSpend: AiSpend = {
  from: '2026-10-21T10:00:00.000Z',
  to: NOW.toISOString(),
  total: {
    calls: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    cost_micros: '0',
    unpriced_calls: 0,
    cache_hits: 0,
  },
  workflows: [],
  runs: [],
};
const MONTH = `GET /stats/ai-spend?from=${encodeURIComponent(
  new Date(NOW.getTime() - 30 * 86_400_000).toISOString(),
)}`;
const asRole =
  (role: 'owner' | 'admin' | 'editor' | 'viewer'): Responder =>
  () =>
    json(200, { ...TEST_SESSION, workspace_role: role });
const routes = (over: Record<string, Responder> = {}): Record<string, Responder> => ({
  'GET /auth/session': asRole('admin'),
  'GET /ops/flags': () => flags(true),
  [MONTH]: () => json(200, noSpend),
  'GET /stats/ai-spend/forecast': () => json(200, forecast),
  [LIST]: () => json(200, { anomalies: [open, perRun, seen] }),
  // The overview's failed-runs read: in production, every run nobody acknowledged (REQ-372).
  'GET /runs?status=failed%2Ccancelled&unacknowledged=true': () =>
    json(200, { runs: [], next_cursor: null }),
  ...over,
});

const sentences = (root: HTMLElement): string[] =>
  within(root)
    .queryAllByRole('listitem')
    .map((li) => li.querySelector('p')?.textContent ?? '');

/** The Acknowledge button of the flag whose sentence starts with the subject. */
async function ackButton(panel: HTMLElement, subject: string): Promise<HTMLElement> {
  const items = await within(panel).findAllByRole('listitem');
  const item = items.find((li) =>
    (li.querySelector('p')?.textContent ?? '').startsWith(`${subject} on`),
  );
  if (item === undefined) throw new Error(`no flag for ${subject}`);
  const button = within(item).getByRole('button', { name: 'Acknowledge' });
  // The sentence describes the button, so a screen reader hears which flag it acknowledges.
  expect(button).toHaveAccessibleDescription(item.querySelector('p')?.textContent ?? '');
  return button;
}

const usagePanel = () => screen.findByRole('region', { name: 'AI spend flags' });

describe('REQ-598: spend anomaly panels', () => {
  it('REQ-598: the usage page lists each flag with its subject, day, amounts and driver', async () => {
    renderSignedIn({ hash: '#/ai/usage', routes: routes() });
    const panel = await usagePanel();
    const [first, , third] = await within(panel).findAllByRole('listitem');
    if (first === undefined || third === undefined) throw new Error('expected three flags');
    expect(sentences(panel)).toEqual([
      'wf_1 on Nov 19: spent $12.00 against a usual $2.00 a day. Cause: more runs than usual.',
      'gpt-big on Nov 18: cost $0.40 a run against a usual $0.10. Cause: a pricier model answered.',
      'wf_3 on Nov 19: spent $12.00 against a usual $2.00 a day. Cause: more calls per run (repair calls).',
    ]);
    expect(within(first).getByRole('link', { name: 'wf_1' })).toHaveAttribute(
      'href',
      '#/workflows/wf_1',
    );
    expect(within(third).getByText('Acknowledged by viewer@example.com on Nov 20.')).toBeDefined();
    expect(within(third).queryByRole('button')).toBeNull();
    expect(sentences(panel).join(' ')).not.toContain('usr_');
  });

  it('REQ-598: an admin acknowledges one flag and it shows as acknowledged', async () => {
    const { calls } = renderSignedIn({
      hash: '#/ai/usage',
      routes: routes({
        [ACK(1)]: () =>
          json(200, {
            anomaly: {
              ...open,
              acknowledged_at: NOW.toISOString(),
              acknowledged_by: 'usr_1',
            },
            already: false,
          }),
      }),
    });
    const panel = await usagePanel();
    await userEvent.click(await ackButton(panel, 'wf_1'));
    expect(await within(panel).findByText('Acknowledged by you on Nov 20.')).toBeDefined();
    expect(within(panel).getByText('Acknowledged by viewer@example.com on Nov 20.')).toBeDefined();
    // Only gpt-big's flag is still open.
    expect(within(panel).getAllByRole('button', { name: 'Acknowledge' })).toHaveLength(1);
    expect(
      calls.filter((c) => c.method === 'POST' && c.path.endsWith('/acknowledge')),
    ).toHaveLength(1);
    expect(within(panel).getByRole('status')).toHaveTextContent('Acknowledged the flag for wf_1.');
  });

  it('REQ-598: a flag someone else acknowledged first is an outcome, not an error', async () => {
    renderSignedIn({
      hash: '#/ai/usage',
      routes: routes({
        [ACK(1)]: () =>
          json(200, {
            anomaly: {
              ...open,
              acknowledged_at: NOW.toISOString(),
              acknowledged_by: 'usr_lee',
            },
            already: true,
          }),
      }),
    });
    const panel = await usagePanel();
    await userEvent.click(await ackButton(panel, 'wf_1'));
    expect(await within(panel).findByRole('status')).toHaveTextContent(
      'Another member had already acknowledged the flag for wf_1.',
    );
    expect(within(panel).queryByRole('alert')).toBeNull();
  });

  it('REQ-598: an email in the already-acknowledged line keeps its own case', async () => {
    renderSignedIn({
      hash: '#/ai/usage',
      routes: routes({
        [ACK(1)]: () =>
          json(200, {
            anomaly: { ...open, acknowledged_at: NOW.toISOString(), acknowledged_by: 'usr_viewer' },
            already: true,
          }),
      }),
    });
    const panel = await usagePanel();
    await userEvent.click(await ackButton(panel, 'wf_1'));
    expect(await within(panel).findByRole('status')).toHaveTextContent(
      'viewer@example.com had already acknowledged the flag for wf_1.',
    );
  });

  it('REQ-598: a flag that is gone says so and reads the list again', async () => {
    let gone = false;
    const { calls } = renderSignedIn({
      hash: '#/ai/usage',
      routes: routes({
        [LIST]: () => json(200, { anomalies: gone ? [perRun, seen] : [open, perRun, seen] }),
        [ACK(1)]: () => {
          gone = true;
          return apiError(404, 'not_found', 'Not found');
        },
      }),
    });
    const panel = await usagePanel();
    await userEvent.click(await ackButton(panel, 'wf_1'));
    expect(await within(panel).findByRole('status')).toHaveTextContent(
      'That flag is no longer there. The list is refreshed.',
    );
    await waitFor(() => {
      expect(sentences(panel).some((t) => t.startsWith('wf_1 on'))).toBe(false);
    });
    expect(listCalls(calls).length).toBeGreaterThanOrEqual(2);
  });

  it('REQ-598: editors and viewers see the flags but no acknowledge button', async () => {
    for (const role of ['editor', 'viewer'] as const) {
      const view = renderSignedIn({
        hash: '#/ai/usage',
        routes: routes({ 'GET /auth/session': asRole(role) }),
      });
      const panel = await usagePanel();
      expect(await within(panel).findAllByRole('listitem')).toHaveLength(3);
      expect(within(panel).queryByRole('button', { name: /^Acknowledge/ })).toBeNull();
      view.unmount();
    }
  });

  it('REQ-598: with no flags the usage page says so plainly', async () => {
    renderSignedIn({
      hash: '#/ai/usage',
      routes: routes({ [LIST]: () => json(200, { anomalies: [] }) }),
    });
    const panel = await usagePanel();
    expect(
      await within(panel).findByText('No workflow or model spent far above its usual day lately.'),
    ).toBeDefined();
  });

  it('REQ-598: a failed read is a line with a named retry, and the rest of the page stays', async () => {
    let fail = true;
    const { calls } = renderSignedIn({
      hash: '#/ai/usage',
      routes: routes({
        [LIST]: () =>
          fail
            ? apiError(500, 'internal_error', 'Internal error')
            : json(200, { anomalies: [open] }),
      }),
    });
    const panel = await usagePanel();
    expect(await within(panel).findByText("The spend flags couldn't load.")).toBeDefined();
    expect(within(panel).queryByRole('alert')).toBeNull();
    expect(screen.getByRole('region', { name: 'This month, UTC' })).toBeDefined();
    fail = false;
    await userEvent.click(within(panel).getByRole('button', { name: 'Retry the spend flags' }));
    await waitFor(() => {
      expect(sentences(panel)[0]).toMatch(/^wf_1 on Nov 19/);
    });
    expect(listCalls(calls).length).toBeGreaterThanOrEqual(2);
  });

  it('REQ-598: with the flag off the usage page neither shows nor reads the flags', async () => {
    const { calls } = renderSignedIn({
      hash: '#/ai/usage',
      routes: routes({ 'GET /ops/flags': () => flags(false) }),
    });
    expect(await screen.findByRole('region', { name: 'This month, UTC' })).toBeDefined();
    expect(screen.queryByRole('region', { name: 'AI spend flags' })).toBeNull();
    expect(listCalls(calls)).toEqual([]);
  });

  it('REQ-598: the overview lists open flags under what needs attention, not acknowledged ones', async () => {
    renderSignedIn({ hash: '', routes: routes() });
    const attention = await screen.findByRole('region', { name: 'Needs attention' });
    expect(
      await within(attention).findByRole('heading', { name: 'AI spend flags, newest first' }),
    ).toBeDefined();
    const texts = within(attention)
      .getAllByRole('listitem')
      .map((li) => li.textContent);
    expect(texts).toEqual([
      'wf_1 on Nov 19: spent $12.00 against a usual $2.00 a day. Cause: more runs than usual.',
      'gpt-big on Nov 18: cost $0.40 a run against a usual $0.10. Cause: a pricier model answered.',
    ]);
    expect(within(attention).getByRole('link', { name: 'All AI spend flags' })).toHaveAttribute(
      'href',
      '#/ai/usage',
    );
    expect(within(attention).queryByText(/^Nothing needs attention/)).toBeNull();
  });

  it('REQ-598: with only acknowledged flags the overview can still say nothing needs attention', async () => {
    renderSignedIn({
      hash: '',
      routes: routes({ [LIST]: () => json(200, { anomalies: [seen] }) }),
    });
    const attention = await screen.findByRole('region', { name: 'Needs attention' });
    expect(await within(attention).findByText(/^Nothing needs attention/)).toBeDefined();
    expect(
      within(attention).queryByRole('heading', { name: 'AI spend flags, newest first' }),
    ).toBeNull();
  });

  it('REQ-598: a failed overview read says so with a retry and is not an all-clear', async () => {
    renderSignedIn({
      hash: '',
      routes: routes({ [LIST]: () => apiError(500, 'internal_error', 'Internal error') }),
    });
    const attention = await screen.findByRole('region', { name: 'Needs attention' });
    expect(await within(attention).findByText("The spend flags couldn't load.")).toBeDefined();
    expect(within(attention).getByRole('button', { name: 'Retry the spend flags' })).toBeDefined();
    expect(within(attention).queryByText(/^Nothing needs attention/)).toBeNull();
  });

  it('REQ-598: the overview and usage page share one read', async () => {
    const { calls } = renderSignedIn({ hash: '', routes: routes() });
    const attention = await screen.findByRole('region', { name: 'Needs attention' });
    await within(attention).findByRole('heading', { name: 'AI spend flags, newest first' });
    window.location.hash = '#/ai/usage';
    const panel = await usagePanel();
    await within(panel).findAllByRole('listitem');
    expect(listCalls(calls)).toHaveLength(1);
  });

  it('REQ-598: off the production profile, with the flag off, or in a token tab nothing reads the flags', async () => {
    const graded = renderSignedIn({
      hash: '',
      routes: routes({ 'GET /ops/flags': () => flags(true, 'graded') }),
    });
    expect(await screen.findByRole('heading', { level: 1, name: 'Overview' })).toBeDefined();
    await waitFor(() => {
      expect(graded.calls.some((c) => c.path === '/ops/flags')).toBe(true);
    });
    expect(listCalls(graded.calls)).toEqual([]);
    graded.unmount();

    const off = renderSignedIn({
      hash: '',
      routes: routes({ 'GET /ops/flags': () => flags(false) }),
    });
    expect(await screen.findByRole('heading', { level: 1, name: 'Overview' })).toBeDefined();
    await waitFor(() => {
      expect(off.calls.some((c) => c.path === '/ops/flags')).toBe(true);
    });
    expect(listCalls(off.calls)).toEqual([]);
    off.unmount();

    const token = renderConsole({
      hash: '',
      routes: routes({
        'GET /workflows': () => json(200, { workflows: [] }),
        'GET /runs': () => json(200, { runs: [], next_cursor: null }),
        'GET /approvals': () => json(200, { approvals: [], next_cursor: null }),
      }),
    });
    expect(await screen.findByRole('heading', { level: 1 })).toBeDefined();
    await new Promise((r) => setTimeout(r, 50));
    expect(listCalls(token.calls)).toEqual([]);
  });

  it('REQ-598: editors and viewers see who acknowledged a flag without reading the roster', async () => {
    const { calls } = renderSignedIn({
      hash: '#/ai/usage',
      routes: routes({ 'GET /auth/session': asRole('viewer') }),
    });
    const panel = await usagePanel();
    expect(
      await within(panel).findByText('Acknowledged by another member on Nov 20.'),
    ).toBeDefined();
    expect(calls.some((c) => c.path === '/workspace/members')).toBe(false);
  });

  it('REQ-598: a refused acknowledge says only owners and admins can', async () => {
    renderSignedIn({
      hash: '#/ai/usage',
      routes: routes({ [ACK(1)]: () => apiError(403, 'forbidden', 'Forbidden') }),
    });
    const panel = await usagePanel();
    await userEvent.click(await ackButton(panel, 'wf_1'));
    expect(await within(panel).findByRole('status')).toHaveTextContent(
      'Only owners and admins can acknowledge a flag.',
    );
    expect(within(panel).queryByRole('alert')).toBeNull();
  });

  it('REQ-598: a gone flag whose re-read fails never claims the list is refreshed', async () => {
    let gone = false;
    renderSignedIn({
      hash: '#/ai/usage',
      routes: routes({
        [LIST]: () =>
          gone
            ? apiError(500, 'internal_error', 'Internal error')
            : json(200, { anomalies: [open, perRun, seen] }),
        [ACK(1)]: () => {
          gone = true;
          return apiError(404, 'not_found', 'Not found');
        },
      }),
    });
    const panel = await usagePanel();
    await userEvent.click(await ackButton(panel, 'wf_1'));
    const status = await within(panel).findByRole('status');
    await waitFor(() => {
      expect(status).toHaveTextContent(
        "That flag is no longer there, and the list couldn't be read again.",
      );
    });
    expect(status.textContent).not.toContain('refreshed');
  });

  it('REQ-598: two quick acknowledgements each keep their own outcome', async () => {
    let releaseFirst: () => void = () => undefined;
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    renderSignedIn({
      hash: '#/ai/usage',
      routes: routes({
        [ACK(1)]: async () => {
          await first;
          return json(200, {
            anomaly: { ...open, acknowledged_at: NOW.toISOString(), acknowledged_by: 'usr_1' },
            already: false,
          });
        },
        [ACK(2)]: () =>
          json(200, {
            anomaly: { ...perRun, acknowledged_at: NOW.toISOString(), acknowledged_by: 'usr_1' },
            already: false,
          }),
      }),
    });
    const panel = await usagePanel();
    await userEvent.click(await ackButton(panel, 'wf_1'));
    await userEvent.click(await ackButton(panel, 'gpt-big'));
    const status = within(panel).getByRole('status');
    await waitFor(() => {
      expect(status).toHaveTextContent('Acknowledged the flag for gpt-big.');
    });
    releaseFirst();
    await waitFor(() => {
      expect(status).toHaveTextContent('Acknowledged the flag for wf_1.');
    });
    expect(status).toHaveTextContent('Acknowledged the flag for gpt-big.');
  });

  it('REQ-598: the overview gives no all-clear before the flags are known, or when they fail', async () => {
    let answer: (r: Response) => void = () => undefined;
    const late = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    const slow = renderSignedIn({
      hash: '',
      routes: routes({ 'GET /ops/flags': () => late }),
    });
    const attention = await screen.findByRole('region', { name: 'Needs attention' });
    await waitFor(() => {
      expect(slow.calls.some((c) => c.path.startsWith('/approvals'))).toBe(true);
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(within(attention).queryByText(/^Nothing needs attention/)).toBeNull();
    // Known and off: the all-clear is back, as before the flags existed.
    answer(flags(false));
    expect(await within(attention).findByText(/^Nothing needs attention/)).toBeDefined();
    slow.unmount();

    renderSignedIn({
      hash: '',
      routes: routes({ 'GET /ops/flags': () => apiError(500, 'internal_error', 'Internal error') }),
    });
    const failed = await screen.findByRole('region', { name: 'Needs attention' });
    expect(await within(failed).findByText("The spend flags couldn't load.")).toBeDefined();
    expect(within(failed).queryByText(/^Nothing needs attention/)).toBeNull();
  });

  it('REQ-598: the overview keeps its loading line until the flags read answers', async () => {
    let answer: (r: Response) => void = () => undefined;
    const late = new Promise<Response>((resolve) => {
      answer = resolve;
    });
    renderSignedIn({ hash: '', routes: routes({ [LIST]: () => late }) });
    const attention = await screen.findByRole('region', { name: 'Needs attention' });
    expect(await within(attention).findByText('Loading...')).toBeDefined();
    answer(json(200, { anomalies: [] }));
    expect(await within(attention).findByText(/^Nothing needs attention/)).toBeDefined();
    expect(within(attention).queryByText('Loading...')).toBeNull();
  });

  it('REQ-598: the panels pass axe loaded, failed and empty on both pages', async () => {
    const loaded = renderSignedIn({ hash: '#/ai/usage', routes: routes() });
    await within(await usagePanel()).findAllByRole('listitem');
    expect(await axeViolations(loaded.container)).toEqual([]);
    loaded.unmount();

    const failed = renderSignedIn({
      hash: '',
      routes: routes({ [LIST]: () => apiError(500, 'internal_error', 'Internal error') }),
    });
    const attention = await screen.findByRole('region', { name: 'Needs attention' });
    await within(attention).findByText("The spend flags couldn't load.");
    expect(await axeViolations(failed.container)).toEqual([]);
    failed.unmount();

    const empty = renderSignedIn({
      hash: '#/ai/usage',
      routes: routes({ [LIST]: () => json(200, { anomalies: [] }) }),
    });
    await within(await usagePanel()).findByText(/^No workflow or model/);
    expect(await axeViolations(empty.container)).toEqual([]);
    empty.unmount();

    const usageFailed = renderSignedIn({
      hash: '#/ai/usage',
      routes: routes({ [LIST]: () => apiError(500, 'internal_error', 'Internal error') }),
    });
    await within(await usagePanel()).findByText("The spend flags couldn't load.");
    expect(await axeViolations(usageFailed.container)).toEqual([]);
    usageFailed.unmount();

    const overviewLoaded = renderSignedIn({ hash: '', routes: routes() });
    const shown = await screen.findByRole('region', { name: 'Needs attention' });
    await within(shown).findByRole('heading', { name: 'AI spend flags, newest first' });
    expect(await axeViolations(overviewLoaded.container)).toEqual([]);
    overviewLoaded.unmount();

    const overviewEmpty = renderSignedIn({
      hash: '',
      routes: routes({ [LIST]: () => json(200, { anomalies: [] }) }),
    });
    const quiet = await screen.findByRole('region', { name: 'Needs attention' });
    await within(quiet).findByText(/^Nothing needs attention/);
    expect(await axeViolations(overviewEmpty.container)).toEqual([]);
  });
});
