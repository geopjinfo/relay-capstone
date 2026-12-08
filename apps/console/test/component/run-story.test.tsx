// @vitest-environment jsdom
import '../support/dom.js';
import { act, screen, waitFor, within } from '@testing-library/react';
import type { Run } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { runStepHref } from '../../src/app/run-step.js';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { runOf, stepOf } from '../support/fixtures.js';
import { openRun, renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';

const announcer = (): HTMLElement => {
  const region = document.querySelector<HTMLElement>('p[aria-live="polite"][aria-atomic="true"]');
  if (region === null) throw new Error('no announcer');
  return region;
};

function story(): HTMLElement {
  return screen.getByRole('region', { name: 'What happened' });
}

describe('run story on the run page (REQ-361)', () => {
  it('REQ-361: each step that ran has a sentence linked to it, and steps ahead are muted', async () => {
    const run = runOf(WF, {
      status: 'waiting_approval',
      steps: [
        stepOf({
          step_seq: 1,
          node_id: 'classify',
          type: 'ai',
          output: { category: 'refund_request' },
        }),
        stepOf({ step_seq: 2, node_id: 'route', type: 'condition', output: { result: true } }),
        stepOf({ step_seq: 3, node_id: 'refund_gate', type: 'approval', status: 'waiting' }),
      ],
    });
    const { container } = renderSignedIn({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, run) },
    });
    await openRun('run_1');
    const items = within(await screen.findByRole('region', { name: 'What happened' })).getAllByRole(
      'listitem',
    );
    expect(items.map((i) => i.textContent)).toEqual([
      'classify, step 1 Succeeded in 12 ms: category refund_request.',
      'route, step 2 Checked: yes, so the run went the "If yes" way.',
      'refund_gate, step 3 Waiting for someone to approve or reject.',
      expect.stringMatching(/^issue_refund Not yet\. /),
      expect.stringMatching(/^notify_customer Not yet\. /),
      expect.stringMatching(/^notify_support Not yet\. /),
    ]);
    expect(within(story()).getByRole('link', { name: 'route, step 2' })).toHaveAttribute(
      'href',
      runStepHref('run_1', 2),
    );
    // Steps not reached have no step to link to, and read muted.
    expect(within(story()).queryByRole('link', { name: /issue_refund/ })).toBeNull();
    expect(items[3]).toHaveClass('text-fg-muted');
    expect(items[0]).not.toHaveClass('text-fg-muted');
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-361: a new step on a live run is read out once, and the first load is not', async () => {
    let current: Run = runOf(WF, {
      steps: [
        stepOf({ step_seq: 1, node_id: 'classify', type: 'ai', output: { category: 'question' } }),
      ],
    });
    const { queryClient } = renderSignedIn({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, current) },
    });
    await openRun('run_1');
    await screen.findByRole('region', { name: 'What happened' });
    expect(announcer()).toBeEmptyDOMElement();
    current = {
      ...current,
      steps: [
        ...current.steps,
        stepOf({ step_seq: 2, node_id: 'route', type: 'condition', output: { result: false } }),
      ],
    };
    await act(async () => {
      await queryClient.refetchQueries({ type: 'active' });
    });
    await waitFor(() => {
      expect(announcer()).toHaveTextContent('route: Checked: no, so the run went the "If no" way.');
    });
  });

  it('REQ-361: a poll with no change stays silent, and a gate decision is read out with the new run status', async () => {
    const waiting = runOf(WF, {
      status: 'waiting_approval',
      steps: [stepOf({ step_seq: 1, node_id: 'refund_gate', type: 'approval', status: 'waiting' })],
    });
    let current: Run = waiting;
    const { queryClient } = renderSignedIn({
      hash: '#/runs/run_1',
      routes: { 'GET /runs/run_1': () => json(200, current) },
    });
    await openRun('run_1');
    await screen.findByRole('region', { name: 'What happened' });
    current = structuredClone(waiting);
    await act(async () => {
      await queryClient.refetchQueries({ type: 'active' });
    });
    expect(announcer()).toBeEmptyDOMElement();
    current = {
      ...waiting,
      status: 'running',
      steps: [stepOf({ step_seq: 1, node_id: 'refund_gate', type: 'approval', duration_ms: 2500 })],
    };
    await act(async () => {
      await queryClient.refetchQueries({ type: 'active' });
    });
    await waitFor(() => {
      expect(announcer()).toHaveTextContent(/^refund_gate: Approved after 2\.5 s\. Run status: \S/);
    });
  });
});
