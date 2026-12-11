// @vitest-environment jsdom
import '../support/dom.js';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Approval, ApprovalPage, RunList, Stats } from '@relay/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { apiError, json, type Recorded, type Responder } from '../support/fake-api.js';
import { runOf, summaryOf } from '../support/fixtures.js';
import { renderConsole, renderSignedIn } from '../support/render.js';

const NOW = new Date('2026-12-01T12:30:00.000Z');
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const WF = 'wf_expense_approval';
// 24 hourly buckets ending with the one holding now: 13:00 yesterday to 12:00 today, UTC.
const FROM_24H = '2026-11-30T13:00:00.000Z';
const FROM_7D = '2026-11-25T00:00:00.000Z';
const enc = encodeURIComponent;
const STATS_24H = `/stats?from=${enc(FROM_24H)}&bucket=hour`;
const STATS_7D = `/stats?from=${enc(FROM_7D)}&bucket=day`;
const RECENT = '/runs';
const ATTENTION_24H = `/runs?status=failed%2Ccancelled&createdFrom=${enc(FROM_24H)}`;
const PENDING = '/approvals?status=pending&limit=50';

const zero = {
  queued: 0,
  running: 0,
  waiting_approval: 0,
  succeeded: 0,
  failed: 0,
  cancelled: 0,
};

function stats(over: Partial<Stats> = {}): Stats {
  return {
    from: FROM_24H,
    to: NOW.toISOString(),
    bucket: 'hour',
    runs: {
      total: 1234,
      by_status: { ...zero, succeeded: 1000, failed: 30, cancelled: 4, running: 200 },
      by_trigger: { manual: 34, webhook: 1200 },
    },
    success_rate: 1000 / 1034,
    duration_ms: { p50: 1500, p95: 42_000 },
    ai_tokens_used: 98_765,
    approvals_pending: 3,
    series: [
      { start: '2026-11-30T13:00:00.000Z', by_status: { ...zero, succeeded: 8, failed: 2 } },
      { start: '2026-12-01T12:00:00.000Z', by_status: { ...zero, running: 3, cancelled: 1 } },
    ],
    ...over,
  };
}

function approval(id: string, createdAt: string): Approval {
  return {
    id,
    run_id: `run_${id}`,
    workflow_id: WF,
    node_id: 'finance_gate',
    step_seq: 2,
    message: `Expense needs approval (${id})`,
    status: 'pending',
    decided_by: null,
    decided_at: null,
    created_at: createdAt,
  };
}

const runs = (list: RunList['runs']): RunList => ({ runs: list, next_cursor: null });
const approvals = (list: Approval[]): ApprovalPage => ({ approvals: list, next_cursor: null });

function recentRuns(count: number): RunList['runs'] {
  return Array.from({ length: count }, (_, i) =>
    summaryOf(
      runOf(WF, {
        run_id: `run_recent_${String(i)}`,
        status: 'succeeded',
        created_at: new Date(NOW.getTime() - (i + 1) * 60_000).toISOString(),
      }),
    ),
  );
}

const failedRun = summaryOf(
  runOf(WF, {
    run_id: 'run_failed_1',
    status: 'failed',
    error: { code: 'step_failed', message: 'HTTP 502 from the ledger' },
    created_at: '2026-12-01T11:00:00.000Z',
  }),
);

function routes(over: Record<string, Responder> = {}): Record<string, Responder> {
  return {
    // The range-bound attention list; production's acknowledged list is overview-acknowledge.test.
    'GET /ops/flags': () => json(200, { profile: 'graded', flags: [] }),
    [`GET ${STATS_24H}`]: () => json(200, stats()),
    [`GET ${RECENT}`]: () => json(200, runs(recentRuns(12))),
    [`GET ${ATTENTION_24H}`]: () => json(200, runs([failedRun])),
    [`GET ${PENDING}`]: () =>
      json(
        200,
        approvals([
          approval('apr_old', '2026-11-30T09:00:00.000Z'),
          approval('apr_new', '2026-12-01T10:00:00.000Z'),
        ]),
      ),
    ...over,
  };
}

const paths = (calls: Recorded[]) => calls.map((c) => `${c.method} ${c.path}`);
const nav = () => screen.getByRole('navigation', { name: 'Main' });
const tile = (label: string) => {
  const term = screen.getByText(label, { selector: 'dt' });
  const box = term.parentElement;
  if (box === null) throw new Error(`no tile ${label}`);
  return box;
};

describe('overview (signed in, REQ-248)', () => {
  it('REQ-248: a token tab keeps v1 workflows at #/ and never asks for the overview', async () => {
    const { calls } = renderConsole({
      hash: '',
      routes: { 'GET /workflows': () => json(200, []) },
    });
    expect(await screen.findByRole('heading', { level: 1, name: 'Workflows' })).toBeDefined();
    expect(within(nav()).queryByRole('link', { name: 'Overview' })).toBeNull();
    expect(paths(calls).some((p) => p.includes('/stats') || p.includes('/runs'))).toBe(false);
  });

  it('REQ-303: the range picker is one segmented control, the current range in solid ink', async () => {
    renderSignedIn({ hash: '', routes: routes() });
    const range = await screen.findByRole('navigation', { name: 'Range' });
    expect(range).toHaveClass('inline-flex', 'border-border-strong', 'p-0.5');
    const current = within(range).getByRole('link', { name: '24 hours' });
    expect(current).toHaveAttribute('aria-current', 'true');
    expect(current).toHaveClass('bg-primary');
    expect(within(range).getByRole('link', { name: '7 days' })).not.toHaveClass('border');
  });

  it('REQ-303: KPI tiles lift with the card elevation', async () => {
    renderSignedIn({ hash: '', routes: routes() });
    expect(await screen.findByRole('heading', { level: 1, name: 'Overview' })).toBeDefined();
    // One joined strip, as in the app preview (D-2283): the strip lifts, not each tile.
    expect((await waitFor(() => tile('Runs'))).closest('dl')).toHaveClass('shadow-card');
  });

  it('REQ-302: the KPIs are one joined strip with trend lines, the lists sit in panels (D-2283)', async () => {
    renderSignedIn({ hash: '', routes: routes() });
    expect(await screen.findByRole('heading', { level: 1, name: 'Overview' })).toBeDefined();
    const strip = (await waitFor(() => tile('Runs'))).closest('dl');
    expect(strip).toHaveClass('rounded-control', 'border', 'overflow-hidden');
    expect(tile('Runs')).toHaveClass('border-t', 'border-l');
    expect(tile('Runs').querySelector('svg[data-spark]')).toHaveAttribute('aria-hidden', 'true');
    expect(tile('Failed').querySelector('svg[data-spark]')).not.toBeNull();
    const attention = await screen.findByRole('heading', { level: 2, name: 'Needs attention' });
    expect(attention.closest('[data-panel]')).toHaveClass('border', 'bg-surface');
    const recent = await screen.findByRole('heading', { level: 2, name: 'Recent runs' });
    expect(recent.closest('[data-panel]')).not.toBeNull();
  });

  it('REQ-248: tiles show the change against the window before, in words as well as colour (D-2285)', async () => {
    const previous = `/stats?from=${enc('2026-11-29T13:00:00.000Z')}&to=${enc(FROM_24H)}&bucket=hour`;
    renderSignedIn({
      hash: '',
      routes: routes({
        [`GET ${previous}`]: () =>
          json(
            200,
            stats({
              runs: {
                total: 1000,
                by_status: { ...zero, succeeded: 900, failed: 20, cancelled: 2 },
                by_trigger: { manual: 0, webhook: 1000 },
              },
              success_rate: 0.99,
            }),
          ),
      }),
    });
    const runsTile = await waitFor(() => {
      const box = tile('Runs');
      expect(box.querySelector('[data-change]')).not.toBeNull();
      return box;
    });
    // 1234 against 1000: up 23.4%, the good way for runs.
    expect(runsTile).toHaveTextContent(/up 23\.4% vs prior 24h/);
    expect(runsTile.querySelector('[data-change]')).toHaveAttribute('data-change', 'good');
    // 30 failures against 20: up 50%, the bad way.
    const failedChange = tile('Failed').querySelector('[data-change]');
    expect(failedChange).toHaveAttribute('data-change', 'bad');
    expect(failedChange).toHaveClass('text-danger-text');
    expect(failedChange).toHaveTextContent(/up 50%/);
    expect(tile('Success rate').querySelector('[data-change]')).toHaveAttribute(
      'data-change',
      'bad',
    );
    expect(tile('Success rate').querySelector('svg[data-spark]')).toHaveClass('text-success-solid');
  });

  it('REQ-248: without the window before, the tiles show no change and nothing breaks (D-2285)', async () => {
    renderSignedIn({ hash: '', routes: routes() });
    await waitFor(() => tile('Runs'));
    expect(document.querySelector('[data-change]')).toBeNull();
  });

  it('REQ-248: a headline says what waits on people and what failed, in status colours (D-2285)', async () => {
    renderSignedIn({ hash: '', routes: routes() });
    const lead = await waitFor(() => {
      const p = document.querySelector<HTMLElement>('[data-lead]');
      if (p === null) throw new Error('no headline yet');
      return p;
    });
    expect(lead).toHaveTextContent(
      '3 approvals wait for a decision. 30 runs failed in the last 24 hours.',
    );
    expect(within(lead).getByText('30 runs failed')).toHaveClass('text-danger-text');
    expect(screen.getByRole('heading', { level: 1, name: 'Overview' })).toBeDefined();
  });

  it('REQ-248: Needs attention rows carry a status-coloured icon square beside the chip (D-2285)', async () => {
    renderSignedIn({ hash: '', routes: routes() });
    const attention = await screen.findByRole('heading', { level: 2, name: 'Needs attention' });
    const panel = attention.closest<HTMLElement>('[data-panel]');
    if (panel === null) throw new Error('no panel');
    const row = (await within(panel).findByText('run_failed_1')).closest<HTMLElement>('[data-row]');
    if (row === null) throw new Error('no row for the failed run');
    const square = row.querySelector('span[aria-hidden="true"]');
    expect(square).toHaveClass('bg-status-failed-bg', 'text-status-failed-fg');
    expect(within(row).getByText('Failed')).toBeDefined();
  });

  it('REQ-248: failures from none in the window before read "from 0", the bad way (D-2285)', async () => {
    const previous = `/stats?from=${enc('2026-11-29T13:00:00.000Z')}&to=${enc(FROM_24H)}&bucket=hour`;
    renderSignedIn({
      hash: '',
      routes: routes({
        [`GET ${previous}`]: () =>
          json(
            200,
            stats({
              runs: {
                total: 1000,
                by_status: { ...zero, succeeded: 1000 },
                by_trigger: { manual: 0, webhook: 1000 },
              },
            }),
          ),
      }),
    });
    const change = await waitFor(() => {
      const found = tile('Failed').querySelector('[data-change]');
      if (found === null) throw new Error('no change yet');
      return found;
    });
    expect(change).toHaveAttribute('data-change', 'bad');
    expect(change).toHaveTextContent(/up from 0/);
  });

  it("REQ-241: the user button leads with the person's initials on the accent (D-2287)", async () => {
    renderSignedIn({ hash: '', routes: routes() });
    const avatar = await waitFor(() => {
      const found = document.querySelector('[data-avatar]');
      if (found === null) throw new Error('no avatar yet');
      return found;
    });
    expect(avatar).toHaveAttribute('aria-hidden', 'true');
    expect(avatar).toHaveClass('bg-accent', 'text-on-primary');
    expect(avatar.textContent).toMatch(/^[A-Z]{1,2}$/);
  });

  it('REQ-302: KPI tiles label with label-caps and set their numbers in Plex Mono', async () => {
    renderSignedIn({ hash: '', routes: routes() });
    expect(await screen.findByRole('heading', { level: 1, name: 'Overview' })).toBeDefined();
    const box = await waitFor(() => tile('Runs'));
    expect(within(box).getByText('Runs', { selector: 'dt' })).toHaveClass('label-caps');
    expect(box.querySelector('dd')).toHaveClass('font-mono');
  });

  it('REQ-248: a session lands on the overview at #/, titled and marked in the nav', async () => {
    const { calls } = renderSignedIn({ hash: '', routes: routes() });
    expect(await screen.findByRole('heading', { level: 1, name: 'Overview' })).toBeDefined();
    await waitFor(() => {
      expect(document.title).toBe('Overview · Relay');
    });
    const link = within(nav()).getByRole('link', { name: 'Overview' });
    expect(link.getAttribute('aria-current')).toBe('page');
    expect(link.getAttribute('href')).toBe('#/');
    await waitFor(() => {
      expect(paths(calls)).toEqual(
        expect.arrayContaining([
          `GET ${STATS_24H}`,
          `GET ${RECENT}`,
          `GET ${ATTENTION_24H}`,
          `GET ${PENDING}`,
        ]),
      );
    });
    // The overview replaces the workflows list as home, so it doesn't load it too.
    expect(paths(calls).some((p) => p.startsWith('GET /workflows'))).toBe(false);
  });

  it('REQ-248: KPI tiles show runs, success rate, failed, p50 and p95, approvals waiting and AI tokens', async () => {
    renderSignedIn({ hash: '', routes: routes() });
    await screen.findByText('Runs', { selector: 'dt' });
    const runsLink = await within(tile('Runs')).findByRole('link');
    expect(runsLink.textContent).toContain('1,234');
    expect(runsLink.getAttribute('href')).toBe('#/runs?range=24h');
    expect(tile('Success rate').textContent).toContain('96.7%');
    const failed = within(tile('Failed')).getByRole('link');
    expect(failed.textContent).toContain('30');
    expect(failed.getAttribute('href')).toBe('#/runs?range=24h&status=failed');
    expect(tile('Duration, p50 / p95').textContent).toMatch(/1\.5\s*s.*42/);
    const waiting = within(tile('Approvals waiting')).getByRole('link');
    expect(waiting.textContent).toContain('3');
    expect(waiting.getAttribute('href')).toBe('#/approvals');
    expect(tile('AI tokens').textContent).toContain('98,765');
  });

  it('REQ-248: the chart has one column per hour, empty hours filled, each described in words', async () => {
    renderSignedIn({ hash: '', routes: routes() });
    const chart = await screen.findByRole('list', {
      name: 'Runs created in the last 24 hours, per hour',
    });
    const columns = within(chart).getAllByRole('listitem');
    expect(columns).toHaveLength(24);
    expect(columns[0]?.textContent).toMatch(/13:00 UTC: 10 runs, 2 failed, 8 succeeded/);
    expect(columns[1]?.textContent).toMatch(/14:00 UTC: 0 runs, 0 failed$/);
    expect(columns[23]?.textContent).toMatch(/12:00 UTC: 4 runs, 0 failed, 1 cancelled, 3 running/);
    // Only the last column is in the tab order; the rest are reached with the arrow keys.
    expect(columns.map((c) => c.tabIndex)).toEqual([...Array<number>(23).fill(-1), 0]);
    expect(screen.getByText('Failed', { selector: 'figcaption span' })).toBeDefined();
    expect(screen.getByText('Other runs', { selector: 'figcaption span' })).toBeDefined();
  });

  it('REQ-248: empty hours draw a baseline tick, and the worst hour for failures is named', async () => {
    const { container } = renderSignedIn({ hash: '', routes: routes() });
    await screen.findByRole('list', { name: /Runs created/ });
    const svg = container.querySelector('figure svg');
    if (svg === null) throw new Error('no bars');
    // 24 hours, two with runs: the other 22 read as zero, not as missing (D-1988).
    const ticks = svg.querySelectorAll('rect[data-series="empty"]');
    expect(ticks).toHaveLength(22);
    expect(ticks[0]?.getAttribute('class')).toBe('chart-empty');
    expect(Number(ticks[0]?.getAttribute('height'))).toBeLessThan(1);
    // The peak is said in words in the caption, and marked over its column for the eye.
    const caption = container.querySelector('figcaption');
    expect(caption).toHaveTextContent(/Most failures: 2 at \w+ \d+, 13:00 UTC/);
    const marks = container.querySelectorAll('[data-peak]');
    expect(marks).toHaveLength(1);
    expect(marks[0]).toHaveTextContent('2 failed');
    expect(marks[0]?.closest('[aria-hidden="true"]')).not.toBeNull();
  });

  it('REQ-248: bars are drawn to scale, failed on the baseline with its hatch, other runs above', async () => {
    const { container } = renderSignedIn({ hash: '', routes: routes() });
    await screen.findByRole('list', { name: /Runs created/ });
    const svg = container.querySelector('figure svg');
    if (svg === null) throw new Error('no bars');
    // The tallest column holds 10 runs, so the axis tops out at 10 and that column fills it.
    expect(svg.getAttribute('viewBox')).toBe('0 0 240 100');
    const failed = svg.querySelectorAll('rect[data-series="failed"]');
    const succeeded = svg.querySelectorAll('rect[data-series="succeeded"]');
    const other = svg.querySelectorAll('rect[data-series="other"]');
    expect(failed).toHaveLength(1);
    // Stacked by status (D-2286): the 8 successes above the failures, the last hour's 4 other runs.
    expect(succeeded).toHaveLength(1);
    expect(succeeded[0]).toHaveClass('chart-succeeded');
    expect(other).toHaveLength(1);
    const [bar] = failed;
    expect(bar?.getAttribute('y')).toBe('80');
    expect(bar?.getAttribute('height')).toBe('20');
    expect(bar?.getAttribute('fill')).toMatch(/^url\(#hatch-[A-Za-z0-9_-]+\)$/);
    expect(
      svg.querySelector(`pattern[id="${(bar?.getAttribute('fill') ?? '').slice(5, -1)}"]`),
    ).not.toBeNull();
    // 79 tall: the 8 successes above the failed segment, less a 1-unit gap.
    expect(succeeded[0]?.getAttribute('y')).toBe('0');
    expect(succeeded[0]?.getAttribute('height')).toBe('79');
    // The last hour: 4 runs, none failed, 40% of the plot.
    expect(other[0]?.getAttribute('y')).toBe('60');
    expect(other[0]?.getAttribute('x')).toBe('232');
    expect(screen.getByText('10', { selector: 'figure span' })).toBeDefined();
  });

  it('REQ-248: a column stacks failed, needs approval, succeeded, then the rest, from the baseline up (D-2286)', async () => {
    const mixed = {
      ...zero,
      failed: 1,
      waiting_approval: 2,
      succeeded: 5,
      running: 1,
      cancelled: 1,
    };
    const { container } = renderSignedIn({
      hash: '',
      routes: routes({
        [`GET ${STATS_24H}`]: () =>
          json(200, stats({ series: [{ start: '2026-12-01T12:00:00.000Z', by_status: mixed }] })),
      }),
    });
    await screen.findByRole('list', { name: /Runs created/ });
    const rects = [
      ...(container.querySelector('figure svg')?.querySelectorAll('rect[data-series]') ?? []),
    ].filter((r) => r.getAttribute('data-series') !== 'empty');
    expect(rects.map((r) => r.getAttribute('data-series'))).toEqual([
      'failed',
      'waiting',
      'succeeded',
      'other',
    ]);
    const ys = rects.map((r) => Number(r.getAttribute('y')));
    expect(ys).toEqual([...ys].sort((a, b) => b - a));
    expect(rects[1]).toHaveClass('chart-waiting');
    expect(screen.getByText('Needs approval', { selector: 'figcaption span' })).toBeDefined();
    expect(screen.getByText('Succeeded', { selector: 'figcaption span' })).toBeDefined();
  });

  it('REQ-248: hovering or focusing a column shows its numbers; arrow keys, Home and End move', async () => {
    const user = userEvent.setup();
    renderSignedIn({ hash: '', routes: routes() });
    const chart = await screen.findByRole('list', { name: /Runs created/ });
    const columns = within(chart).getAllByRole('listitem');
    const first = columns[0];
    const last = columns[23];
    if (first === undefined || last === undefined) throw new Error('no columns');
    const readout = () => document.querySelector('figure [data-tooltip]')?.textContent;
    expect(readout()).toBe('Point at or focus a column for its numbers.');
    fireEvent.mouseEnter(first);
    expect(readout()).toMatch(/13:00 UTC: 10 runs, 2 failed/);
    fireEvent.mouseLeave(chart);
    expect(readout()).toBe('Point at or focus a column for its numbers.');

    await user.tab();
    while (document.activeElement !== last) await user.tab();
    expect(readout()).toMatch(/12:00 UTC: 4 runs/);
    // Escape hides the numbers and leaves focus where it was (WCAG 1.4.13).
    await user.keyboard('{Escape}');
    expect(readout()).toBe('Point at or focus a column for its numbers.');
    expect(document.activeElement).toBe(last);
    await user.keyboard('{Home}');
    expect(document.activeElement).toBe(first);
    expect(first.tabIndex).toBe(0);
    expect(last.tabIndex).toBe(-1);
    await user.keyboard('{ArrowRight}');
    expect(document.activeElement).toBe(columns[1]);
    await user.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(document.activeElement).toBe(first);
    await user.keyboard('{End}');
    expect(document.activeElement).toBe(last);
  });

  it('REQ-248: the same numbers are in a table, every status per hour', async () => {
    renderSignedIn({ hash: '', routes: routes() });
    const table = await screen.findByRole('table', {
      name: 'Runs created in the last 24 hours, per hour, times in UTC',
      hidden: true,
    });
    const rows = within(table).getAllByRole('row', { hidden: true });
    expect(rows).toHaveLength(25);
    const cells = (i: number) =>
      within(rows[i] ?? table)
        .getAllByRole('cell', { hidden: true })
        .map((c) => c.textContent);
    // Runs, failed, succeeded, cancelled, running, queued, waiting.
    expect(cells(1)).toEqual(['10', '2', '8', '0', '0', '0', '0']);
    expect(cells(24)).toEqual(['4', '0', '0', '1', '3', '0', '0']);
  });

  it('REQ-248: switching range keeps the previous chart while the next stats load', async () => {
    const user = userEvent.setup();
    renderSignedIn({
      hash: '',
      routes: routes({
        [`GET ${STATS_7D}`]: () => new Promise<Response>(() => {}),
        [`GET /runs?status=failed%2Ccancelled&createdFrom=${enc(FROM_7D)}`]: () =>
          json(200, runs([])),
      }),
    });
    expect(
      await screen.findByRole('list', { name: 'Runs created in the last 24 hours, per hour' }),
    ).toBeDefined();

    await user.click(screen.getByRole('link', { name: '7 days' }));

    expect(
      screen.getByRole('list', { name: 'Runs created in the last 24 hours, per hour' }),
    ).toBeDefined();
    expect(screen.queryByText('Loading…')).toBeNull();
  });

  it('REQ-248: the range is in the URL; 7 days asks for daily buckets and draws 7 columns', async () => {
    const { calls } = renderSignedIn({
      hash: '#/?range=7d',
      routes: routes({
        [`GET ${STATS_7D}`]: () =>
          json(
            200,
            stats({
              from: FROM_7D,
              bucket: 'day',
              series: [{ start: '2026-11-27T00:00:00.000Z', by_status: { ...zero, failed: 5 } }],
            }),
          ),
        [`GET /runs?status=failed%2Ccancelled&createdFrom=${enc(FROM_7D)}`]: () =>
          json(200, runs([])),
      }),
    });
    const chart = await screen.findByRole('list', {
      name: 'Runs created in the last 7 days, per day',
    });
    const columns = within(chart).getAllByRole('listitem');
    expect(columns).toHaveLength(7);
    expect(columns[2]?.textContent).toMatch(/UTC: 5 runs, 5 failed/);
    const ranges = screen.getByRole('navigation', { name: 'Range' });
    expect(within(ranges).getByRole('link', { name: '7 days' }).getAttribute('aria-current')).toBe(
      'true',
    );
    expect(within(ranges).getByRole('link', { name: '24 hours' }).getAttribute('href')).toBe('#/');
    expect(within(ranges).getByRole('link', { name: '30 days' }).getAttribute('href')).toBe(
      '#/?range=30d',
    );
    expect(within(tile('Runs')).getByRole('link').getAttribute('href')).toBe('#/runs?range=7d');
    expect(paths(calls)).not.toContain(`GET ${STATS_24H}`);
  });

  it('REQ-248: 30 days draws 30 daily columns, labelled every fifth day', async () => {
    const from30 = '2026-11-02T00:00:00.000Z';
    const { container } = renderSignedIn({
      hash: '#/?range=30d',
      routes: routes({
        [`GET /stats?from=${enc(from30)}&bucket=day`]: () =>
          json(200, stats({ from: from30, bucket: 'day', series: [] })),
        [`GET /runs?status=failed%2Ccancelled&createdFrom=${enc(from30)}`]: () =>
          json(200, runs([])),
      }),
    });
    const chart = await screen.findByRole('list', {
      name: 'Runs created in the last 30 days, per day',
    });
    expect(within(chart).getAllByRole('listitem')).toHaveLength(30);
    const ticks = [
      ...container.querySelectorAll('figure [aria-hidden="true"].flex.gap-0\\.5 > span'),
    ]
      .map((t) => t.textContent)
      .filter((t) => t !== '');
    expect(ticks).toHaveLength(6);
  });

  it('REQ-248: a list that fails shows its error and never reads as nothing needing attention', async () => {
    renderSignedIn({
      hash: '',
      routes: routes({
        [`GET ${PENDING}`]: () => apiError(403, 'forbidden', 'Approvals are not readable'),
        [`GET ${ATTENTION_24H}`]: () => json(200, runs([])),
      }),
    });
    const section = await screen.findByRole('region', { name: 'Needs attention' });
    expect(await within(section).findByText('Approvals are not readable')).toBeDefined();
    expect(within(section).queryByText(/Nothing needs attention/)).toBeNull();
  });

  it('REQ-248: an unknown range falls back to 24 hours', async () => {
    renderSignedIn({ hash: '#/?range=1y', routes: routes() });
    expect(
      await screen.findByRole('list', { name: 'Runs created in the last 24 hours, per hour' }),
    ).toBeDefined();
  });

  it('REQ-248: each waiting approval offers Review', async () => {
    renderSignedIn({ hash: '', routes: routes() });
    const section = await screen.findByRole('region', { name: 'Needs attention' });
    const review = await waitFor(() => {
      const found = within(section)
        .getAllByRole('link')
        .find(
          (link) =>
            link.getAttribute('href') === '#/approvals?approval=apr_old' &&
            link.textContent.startsWith('Review'),
        );
      if (found === undefined) throw new Error('no Review action for apr_old');
      return found;
    });
    expect(review).toHaveTextContent('Review Expense needs approval (apr_old)');
    expect(review).toHaveClass('border-border-strong', 'text-sm');
    expect(section).toHaveTextContent('Approve or reject to let the run go on.');
  });

  it('REQ-248: a failed run outside production offers Open run', async () => {
    renderSignedIn({ hash: '', routes: routes() });
    const section = await screen.findByRole('region', { name: 'Needs attention' });
    const open = await waitFor(() => {
      const found = within(section)
        .getAllByRole('link')
        .find(
          (link) =>
            link.getAttribute('href') === '#/runs/run_failed_1' &&
            link.textContent.startsWith('Open run'),
        );
      if (found === undefined) throw new Error('no Open run action for run_failed_1');
      return found;
    });
    expect(open).toHaveTextContent(`Open run ${failedRun.workflow_name}, run ${failedRun.run_id}`);
    expect(open).toHaveClass('border-border-strong', 'text-sm');
    expect(within(section).queryByRole('button', { name: /^Acknowledge/ })).toBeNull();
  });

  it('REQ-248: the attention list shows approvals waiting oldest first, then failed or cancelled runs', async () => {
    renderSignedIn({ hash: '', routes: routes() });
    const section = await screen.findByRole('region', { name: 'Needs attention' });
    // The run list waits for the profile (REQ-372), so it can land after the approvals.
    await within(section).findByRole('link', { name: failedRun.workflow_name });
    const links = within(section).getAllByRole('link');
    expect(links.map((l) => [l.textContent, l.getAttribute('href')])).toEqual([
      ['Expense needs approval (apr_old)', '#/approvals?approval=apr_old'],
      ['Review Expense needs approval (apr_old)', '#/approvals?approval=apr_old'],
      ['Expense needs approval (apr_new)', '#/approvals?approval=apr_new'],
      ['Review Expense needs approval (apr_new)', '#/approvals?approval=apr_new'],
      ['All approvals waiting', '#/approvals'],
      [failedRun.workflow_name, '#/runs/run_failed_1'],
      [`Open run ${failedRun.workflow_name}, run ${failedRun.run_id}`, '#/runs/run_failed_1'],
      ['All failed or cancelled runs', '#/runs?range=24h&status=failed%2Ccancelled'],
    ]);
    expect(section.textContent).toContain('HTTP 502 from the ledger');
  });

  it('REQ-248: with nothing waiting and nothing failed the attention list says so', async () => {
    renderSignedIn({
      hash: '',
      routes: routes({
        [`GET ${ATTENTION_24H}`]: () => json(200, runs([])),
        [`GET ${PENDING}`]: () => json(200, approvals([])),
      }),
    });
    const section = await screen.findByRole('region', { name: 'Needs attention' });
    expect(await within(section).findByText(/Nothing needs attention/)).toBeDefined();
  });

  it('REQ-248: recent runs shows the newest 10 and links to every run', async () => {
    renderSignedIn({ hash: '', routes: routes() });
    const section = await screen.findByRole('region', { name: 'Recent runs' });
    const items = await within(section).findAllByRole('listitem');
    expect(items).toHaveLength(10);
    expect(
      within(items[0] ?? section)
        .getByRole('link')
        .getAttribute('href'),
    ).toBe('#/runs/run_recent_0');
    expect(within(section).getByRole('link', { name: 'All runs' }).getAttribute('href')).toBe(
      '#/runs',
    );
  });

  it('REQ-248: a stats failure blanks the tiles and chart and says so; the lists still work', async () => {
    renderSignedIn({
      hash: '',
      routes: routes({ [`GET ${STATS_24H}`]: () => apiError(403, 'forbidden', 'no') }),
    });
    expect(await screen.findByText(/numbers for this range couldn’t load/)).toBeDefined();
    expect(tile('Runs').textContent).toContain('unknown');
    expect(screen.queryByRole('list', { name: /Runs created/ })).toBeNull();
    const recent = screen.getByRole('region', { name: 'Recent runs' });
    expect(await within(recent).findAllByRole('listitem')).toHaveLength(10);
  });

  it('REQ-248: the overview has no axe violations', async () => {
    const { container } = renderSignedIn({ hash: '', routes: routes() });
    await screen.findByRole('list', { name: /Runs created/ });
    await within(screen.getByRole('region', { name: 'Recent runs' })).findAllByRole('listitem');
    expect(await axeViolations(container)).toEqual([]);
  });
  it('REQ-302: the chart and Needs attention share a row; Getting started and recent runs follow', async () => {
    renderSignedIn({ hash: '', routes: routes() });
    const chart = await screen.findByRole('list', { name: /Runs created/ });
    const attention = screen.getByRole('heading', { level: 2, name: 'Needs attention' });
    const recent = screen.getByRole('region', { name: 'Recent runs' });
    const row = attention.closest('section')?.parentElement;
    expect(row?.className).toMatch(/xl:grid-cols-/);
    expect(row?.contains(chart)).toBe(true);
    expect(row?.contains(recent)).toBe(false);
    const after = (a: Element, b: Element) =>
      (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    expect(after(chart, attention)).toBe(true);
    expect(after(attention, recent)).toBe(true);
    const getting = screen.queryByRole('region', { name: 'Getting started' });
    if (getting !== null) {
      expect(after(attention, getting)).toBe(true);
      expect(after(getting, recent)).toBe(true);
    }
  });
});
