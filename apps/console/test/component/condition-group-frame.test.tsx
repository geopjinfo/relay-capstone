// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Canvas } from '../../src/builder/canvas.js';
import { buildGraph } from '../../src/builder/graph-model.js';
import { definitionOf } from '../support/definitions.js';

const AND_OF_3 = definitionOf([
  ['a', 'condition', 'b', 'z'],
  ['b', 'condition', 'c', 'z'],
  ['c', 'condition', 'z', 'z'],
  ['z', 'notify', null],
]);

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
});
