// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { CatalogNode } from '@relay/contract';
import { Canvas } from '../../src/builder/canvas.js';
import { InsertContext } from '../../src/builder/insert-edge.js';
import { buildGraph, TRIGGER_ID } from '../../src/builder/graph-model.js';
import { axeViolations } from '../support/axe.js';
import { json } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';

function cards(root: ParentNode): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>('.react-flow__node')].filter(
    (n) => n.getAttribute('tabindex') !== null,
  );
}

function card(root: ParentNode, id: string): HTMLElement {
  const found = cards(root).find((n) => n.dataset['id'] === id);
  if (found === undefined) throw new Error(`no card ${id}`);
  return found;
}

const stops = (root: ParentNode): (string | undefined)[] =>
  cards(root)
    .filter((n) => n.tabIndex === 0)
    .map((n) => n.dataset['id']);

async function drawn(): Promise<HTMLElement> {
  const { container } = render(
    <InsertContext.Provider value={() => undefined}>
      <Canvas graph={buildGraph(workflowFor(WF).definition)} label="Builder canvas" mode="edit" />
    </InsertContext.Provider>,
  );
  await screen.findByText('refund_gate');
  await waitFor(() => {
    expect(card(container, 'classify').style.transform).not.toBe('');
  });
  return container;
}

describe('large flows on the builder canvas (REQ-326)', () => {
  it('REQ-326: the canvas is one tab stop: the trigger card, with every other card, "+" and fold button out of the Tab order', async () => {
    const container = await drawn();
    expect(stops(container)).toEqual([TRIGGER_ID]);
    expect(cards(container).length).toBeGreaterThan(5);
    for (const plus of screen.getAllByRole('button', { name: /^Add a step: / })) {
      expect(plus).toHaveAttribute('tabindex', '-1');
    }
    expect(
      screen.getByRole('button', { name: 'Collapse Yes branch of route, 3 steps' }),
    ).toHaveAttribute('tabindex', '-1');
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-326: the arrow keys, Home and End move focus and the tab stop between cards in reading order', async () => {
    const container = await drawn();
    const trigger = card(container, TRIGGER_ID);
    act(() => {
      trigger.focus();
    });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    expect(card(container, 'classify')).toHaveFocus();
    await waitFor(() => {
      expect(stops(container)).toEqual(['classify']);
    });
    fireEvent.keyDown(card(container, 'classify'), { key: 'ArrowRight' });
    expect(card(container, 'route')).toHaveFocus();
    // The card holding the stop puts its own buttons back in the Tab order.
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: 'Collapse Yes branch of route, 3 steps' }),
      ).not.toHaveAttribute('tabindex', '-1');
    });
    fireEvent.keyDown(card(container, 'route'), { key: 'ArrowUp' });
    expect(card(container, 'classify')).toHaveFocus();

    const order = cards(container)
      .map((n) => ({ id: n.dataset['id'], box: n.style.transform }))
      .map(({ id, box }) => {
        const [x, y] = (/translate\(([-\d.]+)px, ?([-\d.]+)px\)/.exec(box) ?? [])
          .slice(1)
          .map(Number);
        return { id, x: x ?? 0, y: y ?? 0 };
      })
      .sort((a, b) => a.y - b.y || a.x - b.x)
      .map((n) => n.id);
    fireEvent.keyDown(card(container, 'classify'), { key: 'End' });
    expect(document.activeElement).toBe(card(container, order.at(-1) ?? ''));
    fireEvent.keyDown(card(container, order.at(-1) ?? ''), { key: 'Home' });
    expect(trigger).toHaveFocus();
    // At the first card, Up stays put.
    fireEvent.keyDown(trigger, { key: 'ArrowUp' });
    expect(trigger).toHaveFocus();
  });

  it('REQ-326: on a selected card the arrow keys still move the card, not the focus', async () => {
    const container = await drawn();
    const classify = card(container, 'classify');
    const home = classify.style.transform;
    act(() => {
      classify.focus();
    });
    fireEvent.keyDown(classify, { key: 'Enter' });
    fireEvent.keyDown(classify, { key: 'ArrowDown' });
    await waitFor(() => {
      expect(card(container, 'classify').style.transform).not.toBe(home);
    });
    expect(card(container, 'classify')).toHaveFocus();
  });

  it('REQ-326: with nothing focused yet, the tab stop follows the step selected outside the canvas', async () => {
    const graph = buildGraph(workflowFor(WF).definition);
    const view = (selected: ReadonlySet<string>) => (
      <Canvas graph={graph} label="Builder canvas" mode="edit" selected={selected} />
    );
    const { container, rerender } = render(view(new Set()));
    await screen.findByText('refund_gate');
    expect(stops(container)).toEqual([TRIGGER_ID]);
    // The Steps list selects a step (REQ-317).
    rerender(view(new Set(['route'])));
    await waitFor(() => {
      expect(stops(container)).toEqual(['route']);
    });
  });

  it('REQ-326: the last card focused keeps the stop over the selection, and a deleted one hands it back', async () => {
    const definition = workflowFor(WF).definition;
    const view = (graph: ReturnType<typeof buildGraph>, selected: ReadonlySet<string>) => (
      <Canvas graph={graph} label="Builder canvas" mode="edit" selected={selected} />
    );
    const { container, rerender } = render(view(buildGraph(definition), new Set()));
    await screen.findByText('refund_gate');
    act(() => {
      card(container, 'classify').focus();
    });
    rerender(view(buildGraph(definition), new Set(['route'])));
    await waitFor(() => {
      expect(stops(container)).toEqual(['classify']);
    });
    const without = {
      ...definition,
      entry: 'route',
      nodes: definition.nodes.filter((n) => n.id !== 'classify'),
    };
    rerender(view(buildGraph(without), new Set(['route'])));
    await waitFor(() => {
      expect(stops(container)).toEqual(['route']);
    });
  });

  it("REQ-326: typing in a step's settings keeps the canvas as it is, so a card moved by hand stays put", async () => {
    const notify: CatalogNode = {
      type: 'notify',
      source: 'pack',
      description: null,
      side_effect: true,
      requires_approval: false,
      branches: [],
      params_schema: {
        type: 'object',
        properties: { message: { type: 'string' } },
        required: ['message'],
        additionalProperties: true,
      },
      templatable: [],
      output_schema: null,
      output_schema_param: null,
      ui: {
        name: 'Send a message',
        description: 'Send a message.',
        icon: 'box',
        category: 'app',
        fields: { message: { label: 'Message', widget: 'textarea' } },
      },
    };
    renderSignedIn({
      hash: `#/workflows/${WF}/builder`,
      routes: {
        [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)),
        'GET /catalog': () => json(200, { nodes: [notify], triggers: [] }),
      },
    });
    const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
    await within(canvas).findByText('refund_gate');
    const moved = card(canvas, 'notify_support');
    await waitFor(() => {
      expect(moved.style.transform).not.toBe('');
    });
    const home = moved.style.transform;
    act(() => {
      moved.focus();
    });
    fireEvent.keyDown(moved, { key: 'Enter' });
    fireEvent.keyDown(moved, { key: 'ArrowDown', shiftKey: true });
    await waitFor(() => {
      expect(card(canvas, 'notify_support').style.transform).not.toBe(home);
    });
    const placed = card(canvas, 'notify_support').style.transform;

    const message = await screen.findByRole('textbox', { name: /^Message/ });
    await userEvent.setup().type(message, ' Thanks.');
    expect(message).toHaveDisplayValue(/ Thanks\.$/);
    expect(card(canvas, 'notify_support').style.transform).toBe(placed);
  });
});
