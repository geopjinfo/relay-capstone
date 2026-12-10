// @vitest-environment jsdom
import '../support/dom.js';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { FailureStats, RunList, Stats } from '@relay/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { savePreference } from '../../src/app/settings.js';
import { axeViolations } from '../support/axe.js';
import { json, type Recorded, type Responder } from '../support/fake-api.js';
import { runOf, summaryOf } from '../support/fixtures.js';
import { renderSignedIn, TEST_SESSION } from '../support/render.js';

const failed = runOf('wf_runaway', {
  run_id: 'run_f1',
  status: 'failed',
  error: { code: 'step_cap_exceeded', message: 'cap', node_id: 'n1' },
});
const list = (): RunList => ({ runs: [summaryOf(failed)], next_cursor: null });
const stats: FailureStats = {
  from: '2026-11-29T10:00:00.000Z',
  to: '2026-11-30T10:00:00.000Z',
  groups: [
    {
      error_code: 'upstream_http',
      runs: 4,
      routed: 1,
      last_failed_at: '2026-11-30T09:00:00.000Z',
      workflow_ids: ['wf_slow_fulfillment'],
      recent_run_ids: ['run_u4', 'run_u3', 'run_u2', 'run_u1'],
    },
    {
      error_code: 'vendor_quota_custom',
      runs: 2,
      routed: 0,
      last_failed_at: '2026-11-30T08:30:00.000Z',
      workflow_ids: Array.from({ length: 10 }, (_, i) => `wf_${String(i)}`),
      recent_run_ids: ['run_v2', 'run_v1'],
    },
    {
      error_code: null,
      runs: 1,
      routed: 0,
      last_failed_at: '2026-11-30T08:00:00.000Z',
      workflow_ids: ['wf_runaway'],
      recent_run_ids: ['run_x1'],
    },
  ],
};

const NOW = new Date('2026-11-30T10:00:00.000Z');
const FROM_24H = '2026-11-29T10:00:00.000Z';
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
  delete document.documentElement.dataset.view;
});

const flag = (name: string, value: boolean) => ({
  name,
  value,
  source: 'env',
  graded: 'forced_off',
  description: name,
});

const enc = encodeURIComponent;
const FROM = enc(FROM_24H);
const counts: Stats = {
  from: FROM_24H,
  to: NOW.toISOString(),
  bucket: 'hour',
  runs: {
    total: 1,
    by_status: {
      queued: 0,
      running: 0,
      waiting_approval: 0,
      succeeded: 0,
      failed: 1,
      cancelled: 0,
    },
    by_trigger: { manual: 0, webhook: 1 },
  },
  success_rate: 0,
  duration_ms: { p50: 1_000, p95: 1_000 },
  ai_tokens_used: 0,
  approvals_pending: 0,
  series: [],
};

/** Every runs-list read these tests make, answered with the one failed run. */
const RUN_PATHS = [
  '/runs?status=failed',
  `/runs?status=failed&createdFrom=${FROM}`,
  `/runs?status=failed&trigger=webhook&createdFrom=${FROM}`,
  `/runs?status=failed&createdFrom=${FROM}&idPrefix=run_f`,
  `/runs?status=failed&createdFrom=${FROM}&retrying=true`,
  `/runs?status=failed%2Ccancelled&createdFrom=${FROM}`,
];

function routes(
  opts: { routing?: boolean; failures?: Responder; role?: 'viewer' } = {},
): Record<string, Responder> {
  const out: Record<string, Responder> = {
    'GET /ops/flags': () =>
      json(200, {
        profile: 'production',
        flags: [flag('RELAY_FAILURE_ROUTING', opts.routing ?? true), flag('RELAY_RECOVERY', true)],
      }),
    [`GET /stats?from=${FROM}`]: () => json(200, counts),
    [`GET /stats/failures?from=${FROM}`]: opts.failures ?? (() => json(200, stats)),
  };
  for (const path of RUN_PATHS) out[`GET ${path}`] = () => json(200, list());
  if (opts.role !== undefined) {
    out['GET /auth/session'] = () => json(200, { ...TEST_SESSION, workspace_role: opts.role });
  }
  return out;
}
const failureCalls = (calls: Recorded[]) =>
  calls.filter((c) => c.path.startsWith('/stats/failures')).map((c) => c.path);
function nth(list: readonly HTMLElement[], i: number): HTMLElement {
  const el = list[i];
  if (el === undefined) throw new Error(`no item ${String(i)}`);
  return el;
}
const REGION = 'Failed runs by error, last 24 hours';

describe('runs list failures by error', () => {
  it('REQ-238: with only Failed and a range picked, failed runs group by error in the api order, for that window', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({
      hash: '#/runs?status=failed&range=24h',
      routes: routes(),
    });
    const section = await screen.findByRole('region', { name: REGION });
    expect(section).toHaveTextContent(/Grouped by when each run failed/);
    const groups = within(section).getAllByRole('listitem');
    expect(groups.map((g) => g.textContent)).toEqual([
      expect.stringContaining('4 runs'),
      expect.stringContaining('2 runs'),
      expect.stringContaining('1 run'),
    ]);
    const [known, unknown, none] = [nth(groups, 0), nth(groups, 1), nth(groups, 2)];
    expect(unknown).toHaveTextContent('vendor_quota_custom');
    expect(none).toHaveTextContent('No error code recorded');
    await user.click(within(known).getByText(/4 runs/));
    expect(within(known).getByText('upstream_http')).toBeVisible();
    expect(known).toHaveTextContent('1 run started the on-failure handler; 3 dead letters.');
    expect(within(known).getByRole('link', { name: 'Recover the newest' })).toHaveAttribute(
      'href',
      '#/runs/run_u4',
    );
    expect(unknown).toHaveTextContent('(the first 10; there may be more)');
    expect(known).not.toHaveTextContent('there may be more');
    expect(none).toHaveTextContent('None started an on-failure handler, so it is a dead letter.');
    expect(failureCalls(calls)).toEqual([`/stats/failures?from=${FROM}`]);
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-238: without a range nothing is asked, since the api would answer only the last 24 hours', async () => {
    const { calls } = renderSignedIn({ hash: '#/runs?status=failed', routes: routes() });
    await screen.findByRole('table');
    await screen.findByText(/Counts need a time range/);
    expect(screen.queryByRole('region', { name: /^Failed runs by error/ })).toBeNull();
    expect(failureCalls(calls)).toEqual([]);
  });

  it.each([
    ['a trigger', 'trigger=webhook'],
    ['an id prefix', 'q=run_f'],
    ['retrying runs', 'retrying=1'],
    ['a second status', 'status=failed,cancelled'],
  ])('REQ-238: with %s picked as well, nothing is asked', async (_name, extra) => {
    const { calls } = renderSignedIn({
      hash: `#/runs?status=failed&range=24h&${extra}`,
      routes: routes(),
    });
    await screen.findByRole('table');
    expect(screen.queryByRole('region', { name: REGION })).toBeNull();
    expect(failureCalls(calls)).toEqual([]);
  });

  it('REQ-238: with failure routing off nothing is asked', async () => {
    const { calls } = renderSignedIn({
      hash: '#/runs?status=failed&range=24h',
      routes: routes({ routing: false }),
    });
    await screen.findByRole('table');
    expect(screen.queryByRole('region', { name: REGION })).toBeNull();
    expect(failureCalls(calls)).toEqual([]);
  });

  it('REQ-238: a viewer in the Simple view gets plain words and opens the run instead of Recover', async () => {
    const user = userEvent.setup();
    savePreference('view', 'simple');
    renderSignedIn({ hash: '#/runs?status=failed&range=24h', routes: routes({ role: 'viewer' }) });
    const section = await screen.findByRole('region', { name: REGION });
    const groups = within(section).getAllByRole('listitem');
    const [known, unknown] = [nth(groups, 0), nth(groups, 1)];
    await user.click(within(known).getByText(/4 runs/));
    expect(known).toHaveTextContent('A follow-up workflow ran for 1 run of these.');
    expect(known).not.toHaveTextContent(/dead letter|on-failure|upstream_http/);
    expect(within(known).queryByRole('link', { name: 'Recover the newest' })).toBeNull();
    expect(within(known).getByRole('link', { name: 'Open the newest run' })).toHaveAttribute(
      'href',
      '#/runs/run_u4',
    );
    expect(unknown).toHaveTextContent('vendor_quota_custom');
    expect(unknown).toHaveTextContent('No follow-up workflow ran for these.');
  });

  it('REQ-238: a failed read shows its error with Try again in place of the groups', async () => {
    renderSignedIn({
      hash: '#/runs?status=failed&range=24h',
      routes: routes({
        failures: () => json(500, { error: { code: 'internal_error', message: 'Broke' } }),
      }),
    });
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByRole('button', { name: 'Try again' })).toBeVisible();
    expect(screen.queryByRole('region', { name: REGION })).toBeNull();
  });
});
