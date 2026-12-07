// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { Canvas } from '../../src/builder/canvas.js';
import { buildGraph } from '../../src/builder/graph-model.js';
import { axeViolations } from '../support/axe.js';
import { workflowFor } from '../support/fixtures.js';

const WF = 'wf_support_triage';

function element(root: ParentNode, selector: string): HTMLElement {
  const found = root.querySelector(selector);
  if (!(found instanceof HTMLElement)) throw new Error(`no ${selector}`);
  return found;
}

function zoomOf(viewport: HTMLElement): number {
  const match = /scale\(([\d.]+)\)/.exec(viewport.style.transform);
  if (match?.[1] === undefined) throw new Error(`no scale in ${viewport.style.transform}`);
  return Number(match[1]);
}

async function openCanvas(mode: 'edit' | 'view' = 'edit') {
  const graph = buildGraph(workflowFor(WF).definition);
  const view = render(
    mode === 'edit' ? (
      <Canvas graph={graph} label="g" mode="edit" />
    ) : (
      <Canvas graph={graph} label="g" />
    ),
  );
  await screen.findByText('classify');
  const card = element(view.container, '[data-id="classify"]');
  // React Flow fits the view again once every card is measured; start after that.
  await waitFor(() => {
    expect(card.style.transform).not.toBe('');
    const hidden = [...view.container.querySelectorAll<HTMLElement>('.react-flow__node')].filter(
      (n) => n.style.visibility === 'hidden',
    );
    expect(hidden).toEqual([]);
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  return {
    ...view,
    card,
    viewport: element(view.container, '.react-flow__viewport'),
    user: userEvent.setup(),
  };
}

describe('canvas zoom, fit and map (REQ-515)', () => {
  it('REQ-515: equals, minus, 0 and F zoom in, out, to actual size and fit, from a card', async () => {
    const { card, viewport, user } = await openCanvas();
    // Fit is queued until React Flow's next render, so give it time before reading.
    await user.click(screen.getByRole('button', { name: 'Fit' }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const fitted = zoomOf(viewport);
    card.focus();
    await user.keyboard('=');
    await waitFor(() => {
      expect(zoomOf(viewport)).toBeGreaterThan(fitted);
    });
    const zoomedIn = zoomOf(viewport);
    await user.keyboard('-');
    await waitFor(() => {
      expect(zoomOf(viewport)).toBeLessThan(zoomedIn);
    });
    await user.keyboard('0');
    await waitFor(() => {
      expect(zoomOf(viewport)).toBe(1);
    });
    await user.keyboard('f');
    await waitFor(() => {
      expect(zoomOf(viewport)).toBeCloseTo(fitted, 5);
    });
    // The keys don't take focus off the card.
    expect(card).toHaveFocus();
  });

  it('REQ-515: the keys work in the read-only graph too, and each says the new zoom', async () => {
    const { container, viewport, user } = await openCanvas('view');
    await user.click(screen.getByRole('button', { name: 'Zoom in' }));
    await user.keyboard('0');
    await waitFor(() => {
      expect(zoomOf(viewport)).toBe(1);
    });
    const live = element(container, '[aria-live="polite"]');
    await waitFor(() => {
      expect(live).toHaveTextContent(/^Zoom 100%$/);
    });
    // The same zoom again is still a change, so it's read again.
    const before = live.textContent;
    await user.keyboard('0');
    await waitFor(() => {
      expect(live.textContent).not.toBe(before);
    });
    expect(live.textContent.trim()).toBe('Zoom 100%');
  });

  it('REQ-515: a modifier or a key already handled leaves the zoom alone', async () => {
    const { card, viewport, user } = await openCanvas();
    const fitted = viewport.style.transform;
    card.focus();
    await user.keyboard('{Control>}={/Control}{Meta>}-{/Meta}{Alt>}0{/Alt}');
    const handled = new KeyboardEvent('keydown', { key: '=', bubbles: true, cancelable: true });
    handled.preventDefault();
    card.dispatchEvent(handled);
    // A control inside the canvas that takes the key first keeps it.
    const takeKeys = (event: KeyboardEvent) => {
      event.preventDefault();
    };
    card.addEventListener('keydown', takeKeys);
    await user.keyboard('=0f');
    card.removeEventListener('keydown', takeKeys);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(viewport.style.transform).toBe(fitted);
  });

  it('REQ-515: Ctrl with the mouse wheel zooms, a plain wheel leaves the page to scroll', async () => {
    const { container, viewport } = await openCanvas();
    const pane = element(container, '.react-flow__pane');
    const fitted = zoomOf(viewport);
    fireEvent.wheel(pane, { deltaY: -100 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(zoomOf(viewport)).toBe(fitted);
    fireEvent.wheel(pane, { deltaY: -100, ctrlKey: true });
    await waitFor(() => {
      expect(zoomOf(viewport)).toBeGreaterThan(fitted);
    });
  });

  it('REQ-515: clicking a spot on the map pans there and keeps the zoom', async () => {
    const { container, viewport } = await openCanvas();
    const zoom = zoomOf(viewport);
    const before = viewport.style.transform;
    const map = container.querySelector('.react-flow__minimap-svg');
    if (map === null) throw new Error('no map');
    fireEvent.click(map, { clientX: 5, clientY: 5 });
    await waitFor(() => {
      expect(viewport.style.transform).not.toBe(before);
    });
    expect(zoomOf(viewport)).toBe(zoom);
  });

  it('REQ-515: the buttons name their keys and the card help names them all', async () => {
    const { card, container } = await openCanvas();
    expect(screen.getByRole('button', { name: 'Zoom in' })).toHaveAttribute(
      'aria-keyshortcuts',
      '=',
    );
    expect(screen.getByRole('button', { name: 'Zoom out' })).toHaveAttribute(
      'aria-keyshortcuts',
      '-',
    );
    expect(screen.getByRole('button', { name: 'Fit' })).toHaveAttribute('aria-keyshortcuts', 'F');
    const help = document.getElementById(card.getAttribute('aria-describedby') ?? '');
    expect(help).toHaveTextContent(
      'Equals or plus zooms in and minus zooms out, 0 goes back to actual size',
    );
    expect(help).toHaveTextContent('Ctrl with the mouse wheel zooms too');
    expect(await axeViolations(container)).toEqual([]);
  });

  it('REQ-515: a button press says the new zoom, and the keys work from a toolbar button', async () => {
    const { card, container, viewport, user } = await openCanvas();
    const live = element(container, '[aria-live="polite"]');
    const zoomIn = screen.getByRole('button', { name: 'Zoom in' });
    card.focus();
    await user.keyboard('0');
    await user.click(screen.getByRole('button', { name: 'Zoom out' }));
    await waitFor(() => {
      expect(live).toHaveTextContent(/^Zoom 83%$/);
    });
    zoomIn.focus();
    await user.keyboard('0');
    await waitFor(() => {
      expect(zoomOf(viewport)).toBe(1);
    });
    expect(zoomIn).toHaveFocus();
    await waitFor(() => {
      expect(live).toHaveTextContent(/^Zoom 100%$/);
    });
  });
});
