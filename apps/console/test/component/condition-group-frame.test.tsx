// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Canvas, VISIBLE_ONLY_FROM } from '../../src/builder/canvas.js';
import { buildGraph } from '../../src/builder/graph-model.js';
import { definitionOf, type Row } from '../support/definitions.js';

const AND_OF_3 = definitionOf([
  ['a', 'condition', 'b', 'z'],
  ['b', 'condition', 'c', 'z'],
  ['c', 'condition', 'z', 'z'],
  ['z', 'notify', null],
]);

const GROUP_AT = 40;
// A long chain of notifies (so visible-only drawing is on) with an AND group of 3 inside it.
function chainWithGroupAt(at: number) {
  const rows: Row[] = [];
  for (let i = 0; i < VISIBLE_ONLY_FROM + 10; i++) {
    const next = i + 1 < VISIBLE_ONLY_FROM + 10 ? `n${String(i + 1)}` : null;
    if (i === at) {
      rows.push(['g40', 'condition', 'g41', `n${String(i + 1)}`]);
      rows.push(['g41', 'condition', 'g42', `n${String(i + 1)}`]);
      rows.push(['g42', 'condition', `n${String(i + 1)}`, `n${String(i + 1)}`]);
    } else rows.push([`n${String(i)}`, 'notify', next]);
  }
  return definitionOf(rows);
}

describe('condition group frame', () => {
  it('REQ-320: an AND chain of 3 draws one hidden frame labelled "AND group · 3"', async () => {
    const { container } = render(
      <Canvas graph={buildGraph(AND_OF_3)} definition={AND_OF_3} label="g" mode="edit" />,
    );
    const label = await screen.findByText('AND group · 3');
    expect(container.querySelectorAll('.graph-cond-frame')).toHaveLength(1);
    const frame = label.closest('.react-flow__node');
    expect(frame).toHaveAttribute('aria-hidden', 'true');
    expect(frame).not.toHaveAttribute('tabindex');
  });

  it('REQ-320: each member card is described as in an AND group of 3, the others are not', async () => {
    render(<Canvas graph={buildGraph(AND_OF_3)} definition={AND_OF_3} label="g" mode="edit" />);
    await screen.findByText('AND group · 3');
    for (const id of ['a', 'b', 'c']) {
      const card = document.querySelector(`[data-id="${id}"]`);
      expect(card).toHaveAccessibleDescription(/in an AND group of 3/);
    }
    expect(document.querySelector('[data-id="z"]')).not.toHaveAccessibleDescription(/AND group/);
  });

  it('REQ-320: without a definition, or with a lone condition, nothing is framed', async () => {
    const lone = definitionOf([
      ['a', 'condition', 'z', 'z'],
      ['z', 'notify', null],
    ]);
    const { container } = render(
      <Canvas graph={buildGraph(lone)} definition={lone} label="g" mode="edit" />,
    );
    await screen.findByText('a');
    expect(container.querySelector('.graph-cond-frame')).toBeNull();
  });

  it("REQ-320: a member card's description keeps React Flow's move help and adds the group", async () => {
    render(<Canvas graph={buildGraph(AND_OF_3)} definition={AND_OF_3} label="g" mode="edit" />);
    await screen.findByText('AND group · 3');
    const card = document.querySelector('[data-id="b"]');
    await waitFor(() => {
      expect(card).toHaveAccessibleDescription(/in an AND group of 3/);
    });
    expect(card).toHaveAccessibleDescription(/arrow keys/i);
    expect(document.querySelector('[data-id="z"]')).toHaveAccessibleDescription(/arrow keys/i);
  });

  it('REQ-320: a card move redraws the frame around its new position', async () => {
    const { container } = render(
      <Canvas graph={buildGraph(AND_OF_3)} definition={AND_OF_3} label="g" mode="edit" />,
    );
    await screen.findByText('AND group · 3');
    const frame = (): HTMLElement => {
      const el = container
        .querySelector('.graph-cond-frame')
        ?.closest<HTMLElement>('.react-flow__node');
      if (el === null || el === undefined) throw new Error('no frame');
      return el;
    };
    const shape = (): string => frame().style.transform + frame().style.height;
    const before = shape();
    const card = document.querySelector<HTMLElement>('[data-id="c"]');
    if (card === null) throw new Error('no card c');
    act(() => {
      card.focus();
    });
    fireEvent.keyDown(card, { key: 'Enter' });
    fireEvent.keyDown(card, { key: 'ArrowDown', shiftKey: true });
    await waitFor(() => {
      expect(shape()).not.toBe(before);
    });
  });

  it('REQ-320: visible-only drawing gives a group with no card in view no frame', async () => {
    const big = chainWithGroupAt(GROUP_AT);
    const { container } = render(
      <Canvas graph={buildGraph(big)} definition={big} label="g" mode="edit" />,
    );
    // jsdom's view reaches n22–n27 and the tail; the group sits between, so none of it is drawn.
    await screen.findByText('n22');
    await waitFor(() => {
      expect(container.querySelector('[data-id="g40"]')).toBeNull();
    });
    expect(container.querySelector('.graph-cond-frame')).toBeNull();
  });

  it('REQ-320: with no definition there are no frames', async () => {
    const { container } = render(<Canvas graph={buildGraph(AND_OF_3)} label="g" mode="edit" />);
    await screen.findByText('a');
    expect(container.querySelector('.graph-cond-frame')).toBeNull();
  });
});
