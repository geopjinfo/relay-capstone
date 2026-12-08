// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { Canvas } from '../../src/builder/canvas.js';
import { InsertContext } from '../../src/builder/insert-edge.js';
import { buildGraph } from '../../src/builder/graph-model.js';
import { findSteps, STEP_SEARCH_LIMIT, StepSearch } from '../../src/builder/step-search.js';
import { axeViolations } from '../support/axe.js';
import { workflowFor } from '../support/fixtures.js';

const WF = 'wf_support_triage';

function card(root: ParentNode, id: string): HTMLElement | undefined {
  return [...root.querySelectorAll<HTMLElement>('.react-flow__node')].find(
    (n) => n.dataset['id'] === id,
  );
}

async function drawn(developer = false): Promise<HTMLElement> {
  const definition = workflowFor(WF).definition;
  const { container } = render(
    <InsertContext.Provider value={() => undefined}>
      <Canvas
        graph={buildGraph(definition, undefined, { issue_refund: 'Pay the refund' })}
        label="Builder canvas"
        mode="edit"
        developer={developer}
      />
    </InsertContext.Provider>,
  );
  await screen.findByText('refund_gate');
  return container;
}

describe('finding a step on the builder canvas (REQ-326 part two)', () => {
  it('REQ-326: a step matches when its name, id or type holds every word typed, in any case', () => {
    const steps = [
      { id: 'notify_customer', label: 'notify_customer', type: 'notify', name: 'Tell the buyer' },
      { id: 'issue_refund', label: 'issue_refund', type: 'order_action' },
      { id: 'route', label: 'route', type: 'condition' },
    ];
    expect(findSteps(steps, 'BUYER tell').map((s) => s.id)).toEqual(['notify_customer']);
    expect(findSteps(steps, 'order').map((s) => s.id)).toEqual(['issue_refund']);
    expect(findSteps(steps, 'o').map((s) => s.id)).toEqual([
      'notify_customer',
      'issue_refund',
      'route',
    ]);
    expect(findSteps(steps, '   ')).toEqual([]);
    expect(findSteps(steps, 'refund buyer')).toEqual([]);
  });

  it('REQ-326: choosing a step hidden in a collapsed branch opens the branch and focuses its card, which keeps the tab stop', async () => {
    const user = userEvent.setup();
    const container = await drawn();
    await user.click(screen.getByRole('button', { name: 'Collapse Yes branch of route, 3 steps' }));
    await waitFor(() => {
      expect(card(container, 'issue_refund')).toBeUndefined();
    });
    const find = screen.getByRole('combobox', { name: 'Find a step' });
    await user.type(find, 'pay');
    const list = screen.getByRole('listbox', { name: 'Matching steps' });
    expect(
      within(list)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Pay the refund']);
    expect(screen.getByText('1 step matches.')).toBeInTheDocument();
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(card(container, 'issue_refund')).toHaveFocus();
    });
    expect(card(container, 'issue_refund')).toHaveAttribute('tabindex', '0');
    expect(find).toHaveValue('');
  });

  it('REQ-326: the arrow keys pick among matches, Escape clears the search, and no match says so', async () => {
    const user = userEvent.setup();
    const container = await drawn(true);
    const find = screen.getByRole('combobox', { name: 'Find a step' });
    await user.type(find, 'notify');
    const options = within(screen.getByRole('listbox')).getAllByRole('option');
    // Developer view names each match's id and type as well.
    expect(options.map((o) => o.textContent)).toEqual([
      'notify_customernotify',
      'notify_supportnotify',
    ]);
    expect(find).toHaveAttribute('aria-activedescendant', options[0]?.id);
    await user.keyboard('{ArrowDown}');
    expect(find).toHaveAttribute('aria-activedescendant', options[1]?.id);
    expect(await axeViolations(container)).toEqual([]);
    await user.keyboard('{Escape}');
    expect(find).toHaveValue('');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    const viewport = container.querySelector<HTMLElement>('.react-flow__viewport');
    const before = viewport?.style.transform;
    // The canvas's zoom keys (F fits, 0 resets, = and - zoom) are text here.
    await user.type(find, 'f0=-');
    expect(find).toHaveValue('f0=-');
    expect(screen.getByText('No step matches.')).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 50));
    expect(viewport?.style.transform).toBe(before);
  });

  it('REQ-326: the list stops at its limit and the status counts the rest', async () => {
    const user = userEvent.setup();
    const many = Array.from({ length: STEP_SEARCH_LIMIT + 5 }, (_, i) => ({
      id: `step_${String(i)}`,
      label: `step_${String(i)}`,
      type: 'notify',
    }));
    render(<StepSearch steps={many} onGo={() => undefined} developer={false} />);
    await user.type(screen.getByRole('combobox', { name: 'Find a step' }), 'step');
    expect(within(screen.getByRole('listbox')).getAllByRole('option')).toHaveLength(
      STEP_SEARCH_LIMIT,
    );
    expect(screen.getByText('25 steps match; the first 20 are listed.')).toBeInTheDocument();
  });

  it('REQ-326: a click on a match pans the canvas to the card out of view and focuses it', async () => {
    const user = userEvent.setup();
    const container = await drawn();
    const viewport = container.querySelector<HTMLElement>('.react-flow__viewport');
    const before = viewport?.style.transform;
    await user.type(screen.getByRole('combobox', { name: 'Find a step' }), 'notify_support');
    await user.click(screen.getByRole('option', { name: 'notify_support' }));
    await waitFor(() => {
      expect(card(container, 'notify_support')).toHaveFocus();
    });
    // The test page has no size, so every card is out of view and the canvas must move.
    await waitFor(() => {
      expect(viewport?.style.transform).not.toBe(before);
    });
  });

  it('REQ-326: the view-only canvas has no search and draws every card, however many', () => {
    const base = workflowFor(WF).definition;
    const nodes = Array.from({ length: 100 }, (_, i) => ({
      id: `s${String(i + 1)}`,
      type: 'notify',
      params: { channel: 'log', message: 'hi' },
      next: i < 99 ? `s${String(i + 2)}` : null,
    }));
    const definition: typeof base = { ...base, entry: 's1', nodes };
    const { container } = render(<Canvas graph={buildGraph(definition)} label="Workflow graph" />);
    expect(screen.queryByRole('combobox', { name: 'Find a step' })).not.toBeInTheDocument();
    // The trigger and End cards make two more.
    expect(container.querySelectorAll('.react-flow__node')).toHaveLength(102);
  });
});
