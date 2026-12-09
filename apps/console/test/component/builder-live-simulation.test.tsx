// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { json, type Recorded } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn, TEST_SESSION } from '../support/render.js';

const WF = 'wf_support_triage';

const ndjson = (lines: unknown[]): Response =>
  new Response(lines.map((l) => `${JSON.stringify(l)}\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'application/x-ndjson' },
  });

const PATH = [
  {
    type: 'step',
    seq: 1,
    node_id: 'classify',
    node_type: 'ai',
    attempt: 1,
    status: 'succeeded',
    input: {},
    output: { category: 'refund_request', priority: 'high', summary: 's' },
    sent: [],
    at_ms: 1,
  },
  { type: 'approval', node_id: 'refund_gate', message: 'm', decision: 'reject', at_ms: 4 },
  { type: 'end', status: 'cancelled', node_id: 'refund_gate', steps_executed: 2, at_ms: 4 },
];

async function openBuilder(options: { liveFlag?: boolean; role?: string } = {}) {
  const view = renderSignedIn({
    hash: `#/workflows/${WF}/builder`,
    routes: {
      'GET /auth/session': () =>
        json(200, { ...TEST_SESSION, workspace_role: options.role ?? 'editor' }),
      'GET /ops/flags': () =>
        json(200, {
          profile: 'production',
          flags: [
            {
              name: 'RELAY_SANDBOX_LIVE_AI',
              value: options.liveFlag ?? true,
              source: 'env',
              graded: 'forced_off',
              description: 'Live simulations',
            },
          ],
        }),
      [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)),
      'GET /catalog': () => json(200, { nodes: [] }),
      [`GET /workflows/${WF}/samples`]: () => json(200, { samples: [] }),
      'POST /sandbox/simulate': () => ndjson(PATH),
      'POST /sandbox/simulate/live': () => ndjson(PATH),
    },
  });
  const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
  await within(canvas).findByText('refund_gate');
  const panel = screen.getByRole('region', { name: 'Simulation' });
  return { ...view, panel, user: userEvent.setup() };
}

const posts = (calls: Recorded[], path: string) =>
  calls.filter((c) => c.method === 'POST' && c.path === path);

describe('live simulation toggle (REQ-338)', () => {
  it('REQ-338: an editor with the flag on gets the toggle, off by default', async () => {
    const { panel } = await openBuilder();
    const toggle = await within(panel).findByRole('checkbox', {
      name: 'Use the real model for AI steps',
    });
    expect(toggle).not.toBeChecked();
    expect(within(panel).getByText(/at no cost/)).toBeInTheDocument();
    expect(within(panel).getByRole('group', { name: 'AI step classify' })).toBeInTheDocument();
  });

  it('REQ-338: viewers, approvers and an api with the flag off get no toggle', async () => {
    for (const options of [{ role: 'viewer' }, { role: 'approver' }, { liveFlag: false }]) {
      const { panel, unmount } = await openBuilder(options);
      await within(panel).findByRole('button', { name: 'Run with sample' });
      expect(
        within(panel).queryByRole('checkbox', { name: 'Use the real model for AI steps' }),
      ).toBeNull();
      unmount();
    }
  });

  it('REQ-338: with the toggle on the run goes to the live route, hides AI choices and can’t be saved as a case', async () => {
    const { panel, calls, user } = await openBuilder();
    await user.click(
      await within(panel).findByRole('checkbox', { name: 'Use the real model for AI steps' }),
    );
    expect(within(panel).getByText(/every call is billed/)).toBeInTheDocument();
    expect(within(panel).queryByRole('group', { name: 'AI step classify' })).toBeNull();
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    expect(
      await within(panel).findByText(/AI steps answered from the real model/),
    ).toBeInTheDocument();
    expect(posts(calls, '/sandbox/simulate/live')).toHaveLength(1);
    expect(posts(calls, '/sandbox/simulate')).toHaveLength(0);
    expect(posts(calls, '/sandbox/simulate/live')[0]?.headers.get('authorization')).toBeNull();
    expect(within(panel).queryByRole('button', { name: 'Save as a test case' })).toBeNull();
  });

  it('REQ-338: with the toggle off the run stays simulated and saveable', async () => {
    const { panel, calls, user } = await openBuilder();
    await within(panel).findByRole('checkbox', { name: 'Use the real model for AI steps' });
    await user.click(within(panel).getByRole('button', { name: 'Run with sample' }));
    await within(panel).findByRole('toolbar', { name: 'Playback' });
    expect(posts(calls, '/sandbox/simulate')).toHaveLength(1);
    expect(posts(calls, '/sandbox/simulate/live')).toHaveLength(0);
    expect(within(panel).getByRole('button', { name: 'Save as a test case' })).toBeInTheDocument();
  });
});
