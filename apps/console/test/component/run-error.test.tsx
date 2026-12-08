// @vitest-environment jsdom
import '../support/dom.js';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { RunCallouts } from '../../src/components/run-callouts.js';
import { runOf, stepOf } from '../support/fixtures.js';

const stepHref = (seq: number): string => `#/runs/run_1?step=${String(seq)}`;

function failedRun(code: string, message: string, nodeId = 'fulfil') {
  return runOf('wf_slow_fulfillment', {
    status: 'failed',
    error: { code, message, node_id: nodeId },
    steps: [
      stepOf({ step_seq: 1, node_id: 'classify', type: 'ai' }),
      stepOf({ step_seq: 2, node_id: nodeId, type: 'order_action', status: 'failed' }),
    ],
  });
}

describe('run error hero (REQ-308)', () => {
  it('REQ-308: a failed run leads with what happened, what is safe and what to do', () => {
    render(
      <RunCallouts
        run={failedRun('upstream_http', 'order_action answered 503')}
        now={0}
        stepHref={stepHref}
      />,
    );
    const hero = screen.getByRole('note', { name: 'Run error' });
    expect(
      within(hero).getByRole('heading', { name: 'The service answered with an error.' }),
    ).toBeInTheDocument();
    expect(hero).toHaveTextContent('a service that honours the key acted on it at most once');
    expect(hero).toHaveTextContent("Read the service's answer in the step");
    // One action, and it is never "retry step".
    const links = within(hero).getAllByRole('link');
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute('href', '#/runs/run_1?step=2');
    expect(within(hero).queryByRole('button', { name: /retry/i })).toBeNull();
  });

  it('REQ-308: the code and message sit under Technical details', () => {
    render(
      <RunCallouts
        run={failedRun('upstream_http', 'order_action answered 503')}
        now={0}
        stepHref={stepHref}
      />,
    );
    const hero = screen.getByRole('note', { name: 'Run error' });
    const details = hero.querySelector('details');
    expect(details).not.toBeNull();
    expect(details?.querySelector('summary')).toHaveTextContent('Technical details');
    expect(details).toHaveTextContent('upstream_http: order_action answered 503');
  });

  it('REQ-308: a step cap says in plain words how many steps ran and that it may be a loop', () => {
    const run = { ...failedRun('max_steps_exceeded', 'step cap of 12 reached'), max_steps: 12 };
    render(<RunCallouts run={run} now={0} stepHref={stepHref} />);
    const hero = screen.getByRole('note', { name: 'Run error' });
    expect(hero).toHaveTextContent(
      'This run stopped after 12 steps, the most this workflow allows. It may be stuck in a loop.',
    );
    expect(hero).not.toHaveTextContent(/raise the cap/);
    // The engine's reason, naming the cap, stays as sent under Technical details.
    expect(hero.querySelector('details')).toHaveTextContent(
      'max_steps_exceeded: step cap of 12 reached',
    );
  });

  it('REQ-308: a step cap links to the workflow, and a rejection offers nothing to fix', () => {
    const { unmount } = render(
      <RunCallouts
        run={failedRun('max_steps_exceeded', 'step cap of 25 reached')}
        now={0}
        stepHref={stepHref}
      />,
    );
    const cap = screen.getByRole('note', { name: 'Run error' });
    expect(within(cap).getByRole('link', { name: 'Open workflow' })).toHaveAttribute(
      'href',
      '#/workflows/wf_slow_fulfillment',
    );
    unmount();
    render(
      <RunCallouts
        run={failedRun('approval_rejected', 'approval apr_1 was rejected')}
        now={0}
        stepHref={stepHref}
      />,
    );
    const rejected = screen.getByRole('note', { name: 'Run error' });
    expect(within(rejected).queryAllByRole('link')).toHaveLength(0);
    expect(rejected).toHaveTextContent('Someone rejected the approval');
  });

  it('REQ-308: the run error shows once, not again beside the step', () => {
    render(
      <RunCallouts
        run={failedRun('upstream_http', 'order_action answered 503')}
        now={0}
        stepHref={stepHref}
      />,
    );
    expect(screen.getAllByText(/order_action answered 503/)).toHaveLength(1);
  });

  it('REQ-308: a step error with no failed step falls back to the workflow', () => {
    const run = runOf('wf_slow_fulfillment', {
      status: 'failed',
      error: { code: 'max_reclaims_exceeded', message: 'reclaimed 5 times' },
      steps: [stepOf({ step_seq: 1, node_id: 'classify', type: 'ai' })],
    });
    render(<RunCallouts run={run} now={0} stepHref={stepHref} />);
    const hero = screen.getByRole('note', { name: 'Run error' });
    expect(within(hero).getAllByRole('link')).toHaveLength(1);
    expect(within(hero).getByRole('link', { name: 'Open workflow' })).toHaveAttribute(
      'href',
      '#/workflows/wf_slow_fulfillment',
    );
  });

  it('REQ-308: a limit cancel explains itself instead of the fallback', () => {
    const run = runOf('wf_slow_fulfillment', {
      status: 'cancelled',
      error: { code: 'run_timeout', message: 'Run exceeded limits.timeout_seconds' },
      steps: [],
    });
    render(<RunCallouts run={run} now={0} stepHref={stepHref} />);
    const hero = screen.getByRole('note', { name: 'Run error' });
    expect(hero).toHaveTextContent('The run went past its time limit');
    expect(hero).not.toHaveTextContent('no description');
  });
});
