// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { RunGraph, WorkflowGraph } from '../../src/graph/graph-view.js';
import { axeViolations } from '../support/axe.js';
import { runOf, stepOf, workflowFor } from '../support/fixtures.js';

function element(root: HTMLElement, selector: string): HTMLElement {
  const found = root.querySelector(selector);
  if (!(found instanceof HTMLElement)) throw new Error(`no ${selector}`);
  return found;
}

const href = (seq: number): string => `#/runs/run_1?step=${String(seq)}`;

describe('graph view', () => {
  it('REQ-249: a workflow renders read-only cards, each a named tab stop', async () => {
    const { container } = render(
      <WorkflowGraph definition={workflowFor('wf_support_triage').definition} />,
    );
    const region = screen.getByRole('group', { name: 'Workflow graph' });
    expect(await within(region).findByText('classify')).toBeInTheDocument();
    expect(within(region).getByText('refund_gate')).toBeInTheDocument();
    expect(within(region).getByText('Webhook trigger')).toBeInTheDocument();
    expect(await within(region).findByText('Yes')).toBeInTheDocument();
    expect(within(region).getByText('No')).toBeInTheDocument();
    const route = container.querySelector('[data-id="route"]');
    expect(route).toHaveAttribute('tabindex', '0');
    expect(route).toHaveAttribute(
      'aria-label',
      'route, condition step, goes to Yes: refund_gate, No: notify_support',
    );
    const zoom = within(region).getByRole('toolbar', { name: 'Zoom' });
    for (const name of ['Zoom in', 'Zoom out', 'Fit'])
      expect(within(zoom).getByRole('button', { name })).toBeEnabled();
    // Read only: no card can be dragged, and no handle starts a connection.
    expect(container.querySelector('.react-flow__node.draggable')).toBeNull();
    expect(container.querySelector('.react-flow__handle.connectable')).toBeNull();
    // Tab reaches the cards in definition order, starting at the trigger.
    const user = userEvent.setup();
    const cards = [...container.querySelectorAll<HTMLElement>('.react-flow__node')];
    expect(cards).toHaveLength(7);
    cards[0]?.focus();
    await user.tab();
    expect(document.activeElement).toBe(container.querySelector('[data-id="classify"]'));
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-249: a run paints each card with its latest step and links to it', async () => {
    const run = runOf('wf_runaway', {
      status: 'failed',
      steps: [
        stepOf({ step_seq: 1, node_id: 'check_order', type: 'http_request' }),
        stepOf({ step_seq: 2, node_id: 'is_shipped', type: 'condition' }),
        stepOf({ step_seq: 3, node_id: 'hold', type: 'delay' }),
        stepOf({ step_seq: 4, node_id: 'check_order', type: 'http_request', status: 'failed' }),
      ],
    });
    const { container } = render(<RunGraph run={run} selectedStep={4} stepHref={href} />);
    const region = screen.getByRole('group', { name: 'Run graph' });
    const latest = await within(region).findByRole('link', {
      name: 'Step 4, ran 2 times',
    });
    expect(latest).toHaveAttribute('href', '#/runs/run_1?step=4');
    expect(latest).toHaveAttribute('aria-current', 'step');
    expect(within(region).getByRole('link', { name: 'Step 2' })).not.toHaveAttribute(
      'aria-current',
    );
    const check = element(container, '[data-id="check_order"] .graph-card');
    expect(check).toHaveAttribute('data-status', 'failed');
    expect(within(check).getByText('failed')).toBeInTheDocument();
    const done = element(container, '[data-id="done"]');
    expect(within(done).getByText('Not reached')).toBeInTheDocument();
    // A linked card's tab stop is its link; a card the run never reached keeps its own.
    expect(container.querySelector('[data-id="check_order"]')).not.toHaveAttribute('tabindex');
    expect(done).toHaveAttribute('tabindex', '0');
    await waitFor(() => {
      expect(container.querySelector('.graph-edge-back')).not.toBeNull();
    });
    expect(container.querySelectorAll('.graph-edge-taken')).toHaveLength(4);
    expect(await axeViolations(container)).toEqual([]);
  });
});
