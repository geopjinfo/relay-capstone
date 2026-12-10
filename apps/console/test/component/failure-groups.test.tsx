// @vitest-environment jsdom
import '../support/dom.js';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { FailureStats, RunList } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { axeViolations } from '../support/axe.js';
import { json, type Recorded, type Responder } from '../support/fake-api.js';
import { runOf, summaryOf } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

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
      error_code: null,
      runs: 1,
      routed: 0,
      last_failed_at: '2026-11-30T08:00:00.000Z',
      workflow_ids: ['wf_runaway'],
      recent_run_ids: ['run_x1'],
    },
  ],
};

function routes(on: boolean): Record<string, Responder> {
  return {
    'GET /ops/flags': () =>
      json(200, {
        profile: 'production',
        flags: [
          {
            name: 'RELAY_FAILURE_ROUTING',
            value: on,
            source: 'env',
            graded: 'forced_off',
            description: 'routing',
          },
        ],
      }),
    'GET /runs': () => json(200, list()),
    'GET /runs?status=failed': () => json(200, list()),
    'GET /stats/failures': () => json(200, stats),
  };
}
const failureCalls = (calls: Recorded[]) =>
  calls.filter((c) => c.path.startsWith('/stats/failures')).map((c) => c.path);

describe('runs list failures by error', () => {
  it('REQ-238: with only Failed picked, failed runs group by error, most first, with Recover the newest', async () => {
    const user = userEvent.setup();
    const { calls } = renderSignedIn({ hash: '#/runs?status=failed', routes: routes(true) });
    const section = await screen.findByRole('region', { name: 'Failed runs by error' });
    const groups = within(section).getAllByRole('listitem');
    expect(groups).toHaveLength(2);
    expect(groups[0]).toHaveTextContent('4 runs');
    expect(groups[1]).toHaveTextContent('Failed with no error code recorded.');
    await user.click(within(groups[0] ?? section).getByText(/4 runs/));
    const body = groups[0] ?? section;
    expect(within(body).getByText('upstream_http')).toBeVisible();
    expect(body).toHaveTextContent('1 run started the on-failure handler; 3 dead letters.');
    expect(within(body).getByRole('link', { name: 'Recover the newest' })).toHaveAttribute(
      'href',
      '#/runs/run_u4',
    );
    expect(groups[1]).toHaveTextContent(
      'None started an on-failure handler, so it is a dead letter.',
    );
    expect(failureCalls(calls)).toEqual(['/stats/failures']);
    expect(await axeViolations(document.body)).toEqual([]);
  });

  it('REQ-238: nothing is asked with failure routing off, or without the Failed filter alone', async () => {
    const off = renderSignedIn({ hash: '#/runs?status=failed', routes: routes(false) });
    await screen.findByRole('table');
    expect(screen.queryByRole('region', { name: 'Failed runs by error' })).toBeNull();
    expect(failureCalls(off.calls)).toEqual([]);
    off.unmount();
    const all = renderSignedIn({ hash: '#/runs', routes: routes(true) });
    await screen.findByRole('table');
    expect(screen.queryByRole('region', { name: 'Failed runs by error' })).toBeNull();
    expect(failureCalls(all.calls)).toEqual([]);
  });
});
