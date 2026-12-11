// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ReactFlowProvider, useReactFlow } from '@xyflow/react';
import { describe, expect, it } from 'vitest';
import { Canvas } from '../../src/builder/canvas.js';
import { InsertContext } from '../../src/builder/insert-edge.js';
import { buildGraph } from '../../src/builder/graph-model.js';
import { axeViolations } from '../support/axe.js';
import { definitionOf, type Row } from '../support/definitions.js';
import { json } from '../support/fake-api.js';
import { workflowFor } from '../support/fixtures.js';
import { renderConsole, renderSignedIn } from '../support/render.js';

const WF = 'wf_support_triage';

function element(root: ParentNode, selector: string): HTMLElement {
  const found = root.querySelector(selector);
  if (!(found instanceof HTMLElement)) throw new Error(`no ${selector}`);
  return found;
}

function PanAway({ card }: { card?: string }) {
  const flow = useReactFlow();
  return (
    <button
      onClick={() => {
        const position = card === undefined ? undefined : flow.getNode(card)?.position;
        void flow.setViewport({
          x: position === undefined ? -2000 : -position.x - 4,
          y: position === undefined ? -2000 : 100 - position.y,
          zoom: 1,
        });
      }}
    >
      Pan away
    </button>
  );
}

describe('builder canvas', () => {
  it('REQ-255: the workflow editor is the builder: the page links to it and has no JSON editor', async () => {
    renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: { [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)) },
    });
    const open = await screen.findByRole('link', { name: 'Open in builder' });
    expect(open).toHaveAttribute('href', `#/workflows/${WF}/builder`);
    // A definition textarea is only ever the hidden Developer view (REQ-324), never the editor.
    expect(screen.queryByRole('textbox', { name: /definition/i })).toBeNull();
    await userEvent.setup().click(open);
    const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
    expect(await within(canvas).findByText('refund_gate')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Publish…' })).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: /definition/i })).toBeNull();
  });

  it('REQ-315: the workflow page links to its builder, which draws the definition to edit', async () => {
    renderSignedIn({
      hash: `#/workflows/${WF}`,
      routes: { [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)) },
    });
    const open = await screen.findByRole('link', { name: 'Open in builder' });
    expect(open).toHaveAttribute('href', `#/workflows/${WF}/builder`);
    await userEvent.setup().click(open);
    expect(
      await screen.findByRole('heading', { level: 1, name: `Builder: ${workflowFor(WF).name}` }),
    ).toBeInTheDocument();
    const canvas = await screen.findByRole('group', { name: 'Builder canvas' });
    expect(await within(canvas).findByText('refund_gate')).toBeInTheDocument();
    expect(within(canvas).getAllByText('End')).toHaveLength(2);
    expect(within(canvas).getByRole('button', { name: 'Tidy' })).toBeEnabled();
    expect(within(canvas).getByRole('img', { name: 'Map of the whole workflow' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Back to the workflow' })).toHaveAttribute(
      'href',
      `#/workflows/${WF}`,
    );
    expect(document.title).toBe(`Builder: ${WF} · Relay`);
  });

  it('REQ-315: the builder goes full bleed, with its title and way back in a bar of its own', async () => {
    renderSignedIn({
      hash: `#/workflows/${WF}/builder`,
      routes: { [`GET /workflows/${WF}`]: () => json(200, workflowFor(WF)) },
    });
    const title = await screen.findByRole('heading', {
      level: 1,
      name: `Builder: ${workflowFor(WF).name}`,
    });
    // The nav column steps aside from md up; the wrapped mobile row stays, so a phone can leave.
    expect(screen.getByRole('navigation', { name: 'Main' }).parentElement).toHaveClass('md:hidden');
    expect(screen.getByRole('main')).not.toHaveClass('max-w-[90rem]');
    // One bar, like the preview (D-2364): the title row joins the shell's top bar, beside who is
    // signed in, and the bar shows no second page title.
    const bar = screen.getByRole('banner');
    expect(bar).toContainElement(title);
    expect(bar.querySelector('[data-page-title]')).toBeNull();
    expect(await within(bar).findByRole('button', { name: 'Ops' })).toBeInTheDocument();
    expect(within(bar).getByRole('link', { name: 'Back to the workflow' })).toHaveAttribute(
      'href',
      `#/workflows/${WF}`,
    );
    // Every other page keeps the nav column and the capped page.
    window.location.hash = `#/workflows/${WF}`;
    expect(await screen.findByRole('link', { name: 'Open in builder' })).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Main' }).parentElement).not.toHaveClass(
      'md:hidden',
    );
    expect(screen.getByRole('main')).toHaveClass('max-w-[90rem]');
  });

  it('REQ-315: a token tab gets no builder and makes no call for it', async () => {
    const { calls } = renderConsole({ hash: `#/workflows/${WF}/builder` });
    expect(
      await screen.findByText("The builder needs a signed-in session. A token tab can't open it."),
    ).toBeInTheDocument();
    expect(calls.some((c) => c.path.startsWith(`/workflows/${WF}`))).toBe(false);
  });

  it('REQ-315: a card moved with the keyboard goes back to its place on Tidy', async () => {
    const { container } = render(
      <Canvas graph={buildGraph(workflowFor(WF).definition)} label="Builder canvas" mode="edit" />,
    );
    await screen.findByText('classify');
    const card = element(container, '[data-id="classify"]');
    await waitFor(() => {
      expect(card.style.transform).not.toBe('');
    });
    const home = card.style.transform;
    card.focus();
    fireEvent.keyDown(card, { key: 'Enter' });
    fireEvent.keyDown(card, { key: 'ArrowRight' });
    await waitFor(() => {
      expect(element(container, '[data-id="classify"]').style.transform).not.toBe(home);
    });
    await userEvent.setup().click(screen.getByRole('button', { name: 'Tidy' }));
    await waitFor(() => {
      expect(element(container, '[data-id="classify"]').style.transform).toBe(home);
    });
    // End pills are markers: not moved, not a tab stop.
    const pill = element(container, '.react-flow__node:has(.graph-pill)');
    expect(pill).not.toHaveAttribute('tabindex');
    expect(pill.className).not.toContain('draggable');
    expect(pill).not.toHaveAttribute('aria-describedby');
    const help = document.getElementById(card.getAttribute('aria-describedby') ?? '');
    expect(help).toHaveTextContent('while it is selected, the arrow keys move it');
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-315: Tidy also fits the whole workflow back in view', async () => {
    const { container } = render(
      <Canvas graph={buildGraph(workflowFor(WF).definition)} label="g" mode="edit" />,
    );
    await screen.findByText('classify');
    const viewport = element(container, '.react-flow__viewport');
    const user = userEvent.setup();
    await waitFor(() => {
      expect(element(container, '[data-id="classify"]').style.transform).not.toBe('');
    });
    await user.click(screen.getByRole('button', { name: 'Zoom in' }));
    const zoomed = viewport.style.transform;
    await user.click(screen.getByRole('button', { name: 'Tidy' }));
    await waitFor(() => {
      expect(viewport.style.transform).not.toBe(zoomed);
    });
    // Where Tidy left the view is where Fit puts it.
    const tidied = viewport.style.transform;
    await user.click(screen.getByRole('button', { name: 'Fit' }));
    expect(viewport.style.transform).toBe(tidied);
  });

  it('REQ-303: step cards lift with the card elevation and lead with a 14 px id', async () => {
    const { container } = render(
      <Canvas graph={buildGraph(workflowFor(WF).definition)} label="g" mode="edit" />,
    );
    const id = await screen.findByText('classify');
    expect(id).toHaveClass('text-sm', 'font-medium');
    expect(element(container, '[data-id="classify"] .graph-card')).toHaveClass('shadow-card');
  });

  it('REQ-315: a card can be dragged with the mouse', async () => {
    const { container } = render(
      <Canvas graph={buildGraph(workflowFor(WF).definition)} label="g" mode="edit" />,
    );
    await screen.findByText('classify');
    const card = element(container, '[data-id="classify"]');
    await waitFor(() => {
      expect(card.style.transform).not.toBe('');
    });
    const home = card.style.transform;
    // d3-drag takes the window off the event's view, which jsdom's constructor won't accept,
    // and listens there for the move and the release.
    const mouse = (target: EventTarget, type: string, clientX: number, clientY: number) => {
      const event = new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY });
      Object.defineProperty(event, 'view', { value: window });
      target.dispatchEvent(event);
    };
    mouse(card, 'mousedown', 100, 100);
    mouse(window, 'mousemove', 160, 130);
    mouse(window, 'mousemove', 220, 160);
    mouse(window, 'mouseup', 220, 160);
    await waitFor(() => {
      expect(element(container, '[data-id="classify"]').style.transform).not.toBe(home);
    });
  });

  it('REQ-315: the minimap sits bottom right, away from the toolbar at top right and the attribution at bottom left', async () => {
    const { container } = render(
      <Canvas graph={buildGraph(workflowFor(WF).definition)} label="g" mode="edit" />,
    );
    await screen.findByText('classify');
    expect(element(container, '.react-flow__minimap')).toHaveClass('bottom', 'right');
    expect(element(container, '.react-flow__attribution')).toHaveClass('bottom', 'left');
    expect(screen.getByRole('toolbar', { name: 'Canvas' })).toHaveClass('top', 'right');
  });

  it('REQ-315: a branch collapses into a step-count chip and expands again', async () => {
    const { container } = render(
      <Canvas graph={buildGraph(workflowFor(WF).definition)} label="g" mode="edit" />,
    );
    await screen.findByText('refund_gate');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Collapse Yes branch of route, 3 steps' }));
    expect(await screen.findByText('3 steps')).toBeInTheDocument();
    expect(screen.queryByText('refund_gate')).toBeNull();
    expect(screen.queryByRole('button', { name: /Collapse Yes branch/ })).toBeNull();
    const chip = element(container, '.react-flow__node:has(.graph-chip)');
    expect(chip).toHaveAttribute('aria-label', 'Yes branch of route, collapsed: 3 steps');
    expect(chip).not.toHaveAttribute('tabindex');
    expect(chip).not.toHaveAttribute('aria-describedby');
    expect(await axeViolations(container)).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Expand Yes branch of route' }));
    expect(await screen.findByText('refund_gate')).toBeInTheDocument();
    expect(screen.queryByText('3 steps')).toBeNull();
  });

  it.each(['Collapse', 'Expand'])(
    'REQ-315: keyboard focus on an off-screen %s button pans the canvas to it',
    async (action) => {
      const { container } = render(
        <ReactFlowProvider>
          <Canvas graph={buildGraph(workflowFor(WF).definition)} label="g" mode="edit" />
          <PanAway />
        </ReactFlowProvider>,
      );
      const collapseName = 'Collapse Yes branch of route, 3 steps';
      const collapse = await screen.findByRole('button', { name: collapseName });
      const user = userEvent.setup();
      if (action === 'Expand') await user.click(collapse);
      const button = await screen.findByRole('button', {
        name: action === 'Expand' ? 'Expand Yes branch of route' : collapseName,
      });
      const viewport = element(container, '.react-flow__viewport');
      await user.click(screen.getByRole('button', { name: 'Pan away' }));
      await waitFor(() => {
        expect(viewport.style.transform).toContain('-2000px');
      });
      const offscreen = viewport.style.transform;
      await user.keyboard('{Shift}');
      act(() => {
        button.focus();
      });
      await waitFor(() => {
        expect(viewport.style.transform).not.toBe(offscreen);
      });
    },
  );

  it.each([
    ['Collapse', 'route'],
    ['Expand', '\u0000collapsed:route:Yes'],
  ])('REQ-315: pointer focus on %s leaves a partly clipped card in place', async (action, card) => {
    const { container } = render(
      <ReactFlowProvider>
        <Canvas graph={buildGraph(workflowFor(WF).definition)} label="g" mode="edit" />
        <PanAway card={card} />
      </ReactFlowProvider>,
    );
    const user = userEvent.setup();
    const collapseName = 'Collapse Yes branch of route, 3 steps';
    const expandName = 'Expand Yes branch of route';
    const collapse = await screen.findByRole('button', { name: collapseName });
    if (action === 'Expand') await user.click(collapse);
    const button = await screen.findByRole('button', {
      name: action === 'Expand' ? expandName : collapseName,
    });
    const viewport = element(container, '.react-flow__viewport');
    await user.click(screen.getByRole('button', { name: 'Pan away' }));
    const clipped = viewport.style.transform;
    await user.pointer({ target: button, keys: '[MouseLeft>]' });
    expect(button).toHaveFocus();
    expect(viewport.style.transform).toBe(clipped);
    await user.pointer({ target: button, keys: '[/MouseLeft]' });
    expect(
      await screen.findByRole('button', { name: action === 'Expand' ? collapseName : expandName }),
    ).toBeInTheDocument();
  });

  it('REQ-315: a keyboard user can select a card, collapse and expand at minimum zoom', async () => {
    const { container } = render(
      <Canvas graph={buildGraph(workflowFor(WF).definition)} label="g" mode="edit" />,
    );
    await screen.findByText('route');
    const user = userEvent.setup();
    act(() => {
      screen.getByRole('button', { name: 'Zoom out' }).focus();
    });
    await user.keyboard('{Enter}'.repeat(16));
    const viewport = element(container, '.react-flow__viewport');
    expect(viewport.style.transform).toContain('scale(0.2)');

    const card = element(container, '[data-id="route"]');
    act(() => {
      card.focus();
    });
    await user.keyboard('{Enter}');
    expect(card).toHaveClass('selected');
    await user.tab();
    const collapseName = 'Collapse Yes branch of route, 3 steps';
    expect(screen.getByRole('button', { name: collapseName })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('button', { name: 'Expand Yes branch of route' })).toHaveFocus();
    expect(screen.queryByText('refund_gate')).toBeNull();
    expect(viewport.style.transform).toContain('scale(0.2)');
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('button', { name: collapseName })).toHaveFocus();
    expect(await screen.findByText('refund_gate')).toBeInTheDocument();
    expect(viewport.style.transform).toContain('scale(0.2)');
  });

  it('REQ-315: keyboard collapse and expand focus the replacement button for the same branch', async () => {
    render(<Canvas graph={buildGraph(workflowFor(WF).definition)} label="g" mode="edit" />);
    const collapseName = 'Collapse No branch of route, 1 step';
    const collapse = await screen.findByRole('button', { name: collapseName });
    const user = userEvent.setup();
    act(() => {
      collapse.focus();
    });
    await user.keyboard('{Enter}');
    const expand = await screen.findByRole('button', { name: 'Expand No branch of route' });
    await waitFor(() => {
      expect(expand).toHaveFocus();
    });
    await user.keyboard(' ');
    const reopened = await screen.findByRole('button', { name: collapseName });
    await waitFor(() => {
      expect(reopened).toHaveFocus();
    });
  });

  it('REQ-315: each branch button names itself starting with the words it shows (WCAG 2.5.3)', async () => {
    render(<Canvas graph={buildGraph(workflowFor(WF).definition)} label="g" mode="edit" />);
    await screen.findByText('refund_gate');
    const collapses = screen.getAllByRole('button', { name: /^Collapse/ });
    expect(collapses.map((b) => b.textContent)).toEqual(['Collapse Yes', 'Collapse No']);
    for (const button of collapses) {
      expect(button.getAttribute('aria-label')).toMatch(new RegExp(`^${button.textContent} `));
    }
    const [yes] = collapses;
    if (yes === undefined) throw new Error('no Collapse Yes');
    await userEvent.setup().click(yes);
    const expand = await screen.findByRole('button', { name: /^Expand/ });
    expect(expand).toHaveTextContent('Expand');
    expect(expand.getAttribute('aria-label')).toMatch(/^Expand /);
  });

  it('REQ-315: a chip is no card to select, while its Expand still takes the pointer', async () => {
    const { container } = render(
      <Canvas graph={buildGraph(workflowFor(WF).definition)} label="g" mode="edit" />,
    );
    await screen.findByText('refund_gate');
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Collapse Yes branch of route, 3 steps' }));
    await screen.findByText('3 steps');
    const chip = element(container, '.react-flow__node:has(.graph-chip)');
    expect(chip).not.toHaveClass('selectable');
    fireEvent.click(chip);
    expect(element(container, '.react-flow__node:has(.graph-chip)')).not.toHaveClass('selected');
    // React Flow turns the pointer off on a card that can't be selected or dragged.
    await user.click(screen.getByRole('button', { name: 'Expand Yes branch of route' }));
    expect(await screen.findByText('refund_gate')).toBeInTheDocument();
  });

  it('REQ-315: a condition removed and added back with the same id comes back open', async () => {
    const rows: Row[] = [
      ['start', 'notify', 'route'],
      ['route', 'condition', 'y1', 'n'],
      ['y1', 'notify', 'y2'],
      ['y2', 'notify', null],
      ['n', 'notify', null],
    ];
    const withRoute = buildGraph(definitionOf(rows));
    const without = buildGraph(
      definitionOf([
        ['start', 'notify', 'n'],
        ['n', 'notify', null],
      ]),
    );
    const { rerender } = render(<Canvas graph={withRoute} label="g" mode="edit" />);
    const name = 'Collapse Yes branch of route, 2 steps';
    await userEvent.setup().click(await screen.findByRole('button', { name }));
    expect(await screen.findByText('2 steps')).toBeInTheDocument();
    rerender(<Canvas graph={without} label="g" mode="edit" />);
    await waitFor(() => {
      expect(screen.queryByText('route')).toBeNull();
    });
    // A fresh graph, as an undo or a paste would bring the condition back.
    rerender(<Canvas graph={buildGraph(definitionOf(rows))} label="g" mode="edit" />);
    expect(await screen.findByText('y1')).toBeInTheDocument();
    expect(screen.queryByText('2 steps')).toBeNull();
    expect(screen.getByRole('button', { name })).toBeInTheDocument();
  });

  it('REQ-315: a card moved by hand goes back to the layout when a branch collapses', async () => {
    const graph = buildGraph(workflowFor(WF).definition);
    const collapseName = 'Collapse Yes branch of route, 3 steps';
    const user = userEvent.setup();
    // Where the layout puts the card with the branch collapsed and nothing moved.
    const plain = render(<Canvas graph={graph} label="g" mode="edit" />);
    await user.click(await screen.findByRole('button', { name: collapseName }));
    await screen.findByText('3 steps');
    let laidOut = '';
    await waitFor(() => {
      laidOut = element(plain.container, '[data-id="classify"]').style.transform;
      expect(laidOut).not.toBe('');
    });
    plain.unmount();

    const { container } = render(<Canvas graph={graph} label="g" mode="edit" />);
    await screen.findByText('classify');
    const card = element(container, '[data-id="classify"]');
    await waitFor(() => {
      expect(card.style.transform).not.toBe('');
    });
    const home = card.style.transform;
    // Moved with the keys: jsdom never ends d3-drag's mouse drag, so its auto-pan runs on.
    card.focus();
    fireEvent.keyDown(card, { key: 'Enter' });
    fireEvent.keyDown(card, { key: 'ArrowRight' });
    fireEvent.keyDown(card, { key: 'ArrowDown' });
    await waitFor(() => {
      expect(element(container, '[data-id="classify"]').style.transform).not.toBe(home);
    });
    await user.click(screen.getByRole('button', { name: collapseName }));
    await screen.findByText('3 steps');
    await waitFor(() => {
      expect(element(container, '[data-id="classify"]').style.transform).toBe(laidOut);
    });
  });

  it.each([
    ['Enter', '{Enter}'],
    ['Space', ' '],
  ])(
    'REQ-315: %s on Collapse and then on Expand folds and unfolds the branch, never selecting the card',
    async (_key, press) => {
      const { container } = render(
        <Canvas graph={buildGraph(workflowFor(WF).definition)} label="g" mode="edit" />,
      );
      const collapseName = 'Collapse Yes branch of route, 3 steps';
      const collapse = await screen.findByRole('button', { name: collapseName });
      const user = userEvent.setup();
      act(() => {
        collapse.focus();
      });
      await user.keyboard(press);
      const expand = await screen.findByRole('button', { name: 'Expand Yes branch of route' });
      await waitFor(() => {
        expect(expand).toHaveFocus();
      });
      expect(screen.queryByText('refund_gate')).toBeNull();
      await user.keyboard(press);
      await waitFor(() => {
        expect(screen.getByRole('button', { name: collapseName })).toHaveFocus();
      });
      expect(await screen.findByText('refund_gate')).toBeInTheDocument();
      expect(element(container, '[data-id="route"]')).not.toHaveClass('selected');
    },
  );

  it('REQ-315: the read-only view draws every card even after branches were collapsed in edit', async () => {
    const graph = buildGraph(workflowFor(WF).definition);
    const { container, rerender } = render(<Canvas graph={graph} label="g" mode="edit" />);
    await userEvent
      .setup()
      .click(await screen.findByRole('button', { name: 'Collapse Yes branch of route, 3 steps' }));
    await screen.findByText('3 steps');
    rerender(<Canvas graph={graph} label="g" mode="view" />);
    expect(await screen.findByText('refund_gate')).toBeInTheDocument();
    expect(screen.queryByText('3 steps')).toBeNull();
    expect(container.querySelector('.graph-chip')).toBeNull();
    expect(screen.queryByRole('button', { name: /^(Collapse|Expand)/ })).toBeNull();
  });

  it('REQ-315: the dotted grid is drawn in Developer view only', async () => {
    const graph = buildGraph(workflowFor(WF).definition);
    const { container, unmount } = render(<Canvas graph={graph} label="g" mode="edit" />);
    await screen.findByText('classify');
    expect(container.querySelector('.react-flow__background')).toBeNull();
    unmount();
    const dev = render(<Canvas graph={graph} label="g" mode="edit" developer />);
    await screen.findByText('classify');
    expect(dev.container.querySelector('.react-flow__background')).not.toBeNull();
  });

  it('REQ-315: the read-only graph has no minimap, no Tidy and no draggable card', async () => {
    const { container } = render(
      <Canvas graph={buildGraph(workflowFor(WF).definition)} label="g" />,
    );
    await screen.findByText('classify');
    expect(screen.queryByRole('button', { name: 'Tidy' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Collapse/ })).toBeNull();
    expect(container.querySelector('.react-flow__minimap')).toBeNull();
    expect(container.querySelector('.react-flow__node.draggable')).toBeNull();
  });
});

describe('edge semantics in the builder (REQ-512)', () => {
  it('REQ-512: the Rejected stub takes no step and its pill is no card to select or move', async () => {
    const opened: unknown[] = [];
    const { container } = render(
      <InsertContext.Provider value={(ref) => opened.push(ref)}>
        <Canvas
          graph={buildGraph(workflowFor(WF).definition)}
          label="Builder canvas"
          mode="edit"
          onFailure="wf_failure_alert"
        />
      </InsertContext.Provider>,
    );
    const canvas = screen.getByRole('group', { name: 'Builder canvas' });
    await within(canvas).findByText('Run stops');
    // The approved way on still takes a step; the stub has no "+".
    expect(
      within(canvas).getByRole('button', {
        name: 'Add a step: refund_gate to issue_refund, approved',
      }),
    ).toBeInTheDocument();
    expect(within(canvas).queryByRole('button', { name: /rejected/i })).toBeNull();
    // An edge is SVG, so it's no HTMLElement for the helper.
    const stub = container.querySelector('.react-flow__edge.graph-edge-stub');
    expect(stub).not.toBeNull();
    expect(stub).not.toHaveClass('selectable');
    expect(stub).not.toHaveAttribute('tabindex');
    const pill = element(container, '.graph-stop').closest('.react-flow__node');
    expect(pill).not.toHaveClass('draggable');
    expect(pill).not.toHaveClass('selectable');
    expect(within(canvas).getByRole('note', { name: 'If the run fails' })).toHaveTextContent(
      'Starts wf_failure_alert',
    );
  });
});
