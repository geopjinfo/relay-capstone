// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
    const zoom = within(region).getByRole('toolbar', { name: 'Canvas' });
    for (const name of ['Zoom in', 'Zoom out', 'Fit'])
      expect(within(zoom).getByRole('button', { name })).toBeEnabled();
    // Read only: no card can be dragged, and no handle starts a connection.
    expect(container.querySelector('.react-flow__node.draggable')).toBeNull();
    expect(container.querySelector('.react-flow__handle.connectable')).toBeNull();
    // Tab reaches the cards in definition order, starting at the trigger.
    const user = userEvent.setup();
    const cards = [...container.querySelectorAll<HTMLElement>('.react-flow__node')].filter(
      (c) => c.querySelector('.graph-card') !== null,
    );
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

  it('REQ-249: zoom and fit move the view; the wheel scrolls the page and Delete removes nothing', async () => {
    const { container } = render(
      <WorkflowGraph definition={workflowFor('wf_support_triage').definition} />,
    );
    const region = screen.getByRole('group', { name: 'Workflow graph' });
    await within(region).findByText('classify');
    const viewport = element(container, '.react-flow__viewport');
    const scale = (): number => Number(/scale\(([\d.]+)\)/.exec(viewport.style.transform)?.[1]);
    await waitFor(() => {
      expect(scale()).toBeGreaterThan(0);
    });
    const user = userEvent.setup();
    const before = scale();
    await user.click(within(region).getByRole('button', { name: 'Zoom in' }));
    await waitFor(() => {
      expect(scale()).toBeGreaterThan(before);
    });
    const zoomed = scale();
    await user.click(within(region).getByRole('button', { name: 'Fit' }));
    await waitFor(() => {
      expect(scale()).not.toBeCloseTo(zoomed, 3);
    });
    const fitted = scale();
    // The wheel isn't the canvas's: the page under it still scrolls.
    const wheel = new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true });
    element(container, '.react-flow__pane').dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(false);
    expect(scale()).toBeCloseTo(fitted, 3);
    // Read only: Delete on a focused card leaves it there.
    const route = element(container, '[data-id="route"]');
    route.focus();
    fireEvent.keyDown(route, { key: 'Delete' });
    fireEvent.keyDown(route, { key: 'Backspace' });
    expect(container.querySelector('[data-id="route"]')).not.toBeNull();
    // Its help text says what works here, not how to move or delete it.
    const help = document.getElementById(route.getAttribute('aria-describedby') ?? '');
    expect(help).toHaveTextContent('Press Tab to move to the next card.');
  });

  it('REQ-249: tabbing to a run card off screen brings it into view', async () => {
    const run = runOf('wf_support_triage', {
      steps: [
        stepOf({ step_seq: 1, node_id: 'classify', type: 'ai' }),
        stepOf({ step_seq: 2, node_id: 'route', type: 'condition' }),
        stepOf({ step_seq: 3, node_id: 'refund_gate', type: 'approval' }),
        stepOf({ step_seq: 4, node_id: 'issue_refund', type: 'order_action' }),
        stepOf({ step_seq: 5, node_id: 'notify_customer', type: 'notify' }),
      ],
    });
    const { container } = render(<RunGraph run={run} selectedStep={null} stepHref={href} />);
    const region = screen.getByRole('group', { name: 'Run graph' });
    const last = await within(region).findByRole('link', { name: 'Step 5' });
    const viewport = element(container, '.react-flow__viewport');
    const user = userEvent.setup();
    for (let i = 0; i < 4; i += 1)
      await user.click(within(region).getByRole('button', { name: 'Zoom in' }));
    const zoomed = viewport.style.transform;
    last.focus();
    await waitFor(() => {
      expect(viewport.style.transform).not.toBe(zoomed);
    });
  });

  it('REQ-249: a condition branch that loops back keeps its Yes or No label', async () => {
    const base = workflowFor('wf_runaway').definition;
    const definition = {
      ...base,
      nodes: base.nodes.map((n) => (n.id === 'is_shipped' ? { ...n, on_false: 'check_order' } : n)),
    };
    const { container } = render(<WorkflowGraph definition={definition} />);
    await waitFor(() => {
      expect(container.querySelector('.graph-edge-back')).not.toBeNull();
    });
    const back = container.querySelector('.graph-edge-back');
    expect(back?.textContent).toContain('No');
  });

  it('REQ-315: the graph view shows the End pills and says where a loop stops', async () => {
    const triage = render(
      <WorkflowGraph definition={workflowFor('wf_support_triage').definition} />,
    );
    expect(await within(triage.container).findAllByText('End')).toHaveLength(2);
    triage.unmount();
    const runaway = workflowFor('wf_runaway').definition;
    const { container } = render(<WorkflowGraph definition={runaway} />);
    await waitFor(() => {
      expect(container.querySelector('.graph-loop-label')).not.toBeNull();
    });
    expect(container.querySelector('.graph-loop-label')).toHaveTextContent(
      `Loop: the run stops at ${String(runaway.limits.max_steps)} steps`,
    );
  });
});

describe('edge semantics on the graph (REQ-512)', () => {
  const triage = workflowFor('wf_support_triage').definition;

  it('REQ-512: the approval reads Approved on its way on and Rejected to a Run stops pill', async () => {
    const { container } = render(<WorkflowGraph definition={triage} />);
    const region = screen.getByRole('group', { name: 'Workflow graph' });
    expect(await within(region).findByText('Approved')).toBeInTheDocument();
    expect(within(region).getByText('Rejected')).toBeInTheDocument();
    expect(within(region).getByText('Run stops')).toBeInTheDocument();
    expect(container.querySelector('[data-id="refund_gate"]')).toHaveAttribute(
      'aria-label',
      'refund_gate, approval step, goes to issue_refund if approved; the run stops if rejected',
    );
    // The pill is a marker, not a stop on the way through the cards.
    const pill = element(region, '.graph-stop').closest('.react-flow__node');
    expect(pill).not.toHaveAttribute('tabindex', '0');
    expect(pill).toHaveAttribute('aria-label', 'Run stops, if refund_gate is rejected');
    expect(await axeViolations(region)).toEqual([]);
  });

  it('REQ-512: failure routing is a workflow-level card, never an edge', async () => {
    const routed = { ...triage, on_failure: { workflow_id: 'wf_failure_alert' } };
    const { container } = render(<WorkflowGraph definition={routed} />);
    const region = screen.getByRole('group', { name: 'Workflow graph' });
    const card = await within(region).findByRole('note', { name: 'If the run fails' });
    expect(card).toHaveTextContent('If the run fails');
    expect(card).toHaveTextContent('Starts wf_failure_alert');
    // No edge or node stands for it.
    expect(container.querySelector('[data-id*="wf_failure_alert"]')).toBeNull();
    expect(await axeViolations(region)).toEqual([]);
  });

  it('REQ-512: without on_failure there is no failure card', async () => {
    render(<WorkflowGraph definition={triage} />);
    const region = screen.getByRole('group', { name: 'Workflow graph' });
    await within(region).findByText('classify');
    expect(within(region).queryByRole('note', { name: 'If the run fails' })).toBeNull();
  });

  it('REQ-512: a run graph shows the failure card from its snapshot', async () => {
    const routed = { ...triage, on_failure: { workflow_id: 'wf_failure_alert' } };
    render(
      <RunGraph run={{ definition: routed, steps: [] }} selectedStep={null} stepHref={href} />,
    );
    const region = screen.getByRole('group', { name: 'Run graph' });
    expect(await within(region).findByRole('note', { name: 'If the run fails' })).toHaveTextContent(
      'Starts wf_failure_alert',
    );
  });
});
