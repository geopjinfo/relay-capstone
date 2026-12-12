// @vitest-environment jsdom
import '../support/dom.js';
import '../support/react-flow.js';
import '../support/builder-chunk.js';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import type { WorkflowDefinition } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { Canvas } from '../../src/builder/canvas.js';
import type { CardPosition } from '../../src/builder/card-position.js';
import { insertStep } from '../../src/builder/edits.js';
import { InsertContext } from '../../src/builder/insert-edge.js';
import { buildGraph } from '../../src/builder/graph-model.js';
import { MOTION } from '../../src/motion/tokens.js';
import { workflowFor } from '../support/fixtures.js';

const triage = workflowFor('wf_support_triage').definition;

function grown(): { definition: WorkflowDefinition; id: string } {
  const result = insertStep(triage, { from: 'classify', port: 'next' }, { type: 'delay' });
  if (!result.ok || result.id === undefined) throw new Error('insert failed');
  return { definition: result.definition, id: result.id };
}

function box(container: HTMLElement): HTMLElement {
  const found = container.querySelector('.graph-canvas');
  if (!(found instanceof HTMLElement)) throw new Error('no canvas');
  return found;
}

function card(container: HTMLElement, id: string): HTMLElement {
  const found = container.querySelector(`[data-id="${id}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`no card ${id}`);
  return found;
}

const editor = (definition: WorkflowDefinition, mode: 'edit' | 'view' = 'edit') => (
  <InsertContext.Provider value={() => undefined}>
    <Canvas graph={buildGraph(definition)} label="Builder canvas" mode={mode} />
  </InsertContext.Provider>
);

// Keeps hand placements the way the builder does, so a drag goes round through a new layout.
function Pinning({ definition }: { definition: WorkflowDefinition }) {
  const [pinned, setPinned] = useState<Readonly<Record<string, CardPosition>>>({});
  return (
    <InsertContext.Provider value={() => undefined}>
      <Canvas
        graph={buildGraph(definition)}
        label="Builder canvas"
        mode="edit"
        pinned={pinned}
        onMove={(move) => {
          if (move.pinned !== undefined) setPinned(move.pinned);
        }}
      />
    </InsertContext.Provider>
  );
}

const names = (container: HTMLElement): string[] =>
  [...container.querySelectorAll('[aria-label]')].map((el) => el.getAttribute('aria-label') ?? '');

describe('builder canvas motion (REQ-355)', () => {
  it('REQ-355: an inserted step glides the cards, fades the new card in and draws its links in, then settles', async () => {
    const { container, rerender } = render(editor(triage));
    await screen.findByText('classify');
    // The first drawing places the cards at once.
    expect(box(container).className).not.toContain('canvas-settle');
    const { definition, id } = grown();
    rerender(editor(definition));
    await waitFor(() => card(container, id));
    expect(box(container).className).toMatch(/\bcanvas-settle canvas-settle-[ab]\b/);
    expect(card(container, id).className).toContain('canvas-arrive');
    expect(card(container, 'classify').className).not.toContain('canvas-arrive');
    await waitFor(() => {
      expect(container.querySelectorAll('path.graph-edge-arrive').length).toBe(2);
    });
    for (const path of container.querySelectorAll('path.graph-edge-arrive')) {
      expect(path.getAttribute('pathLength')).toBe('1');
    }
    // One settled state, read as a whole: React Flow takes the canvas's nodes and edges into its
    // own store after the commit that ends the glide, so the card and links lose their arrival
    // classes a commit after the canvas box does. Checking them after the box alone raced that
    // second commit under load (CI, 2026-12-10).
    await waitFor(() => {
      expect(box(container).className).not.toContain('canvas-settle');
      expect(card(container, id).className).not.toContain('canvas-arrive');
      expect(container.querySelector('.graph-edge-arrive')).toBeNull();
    });
  });

  it('REQ-355: a step deleted glides the cards that close the gap, with nothing new arriving', async () => {
    const { definition, id } = grown();
    const { container, rerender } = render(editor(definition));
    await waitFor(() => card(container, id));
    rerender(editor(triage));
    await waitFor(() => {
      expect(container.querySelector(`[data-id="${id}"]`)).toBeNull();
    });
    expect(box(container).className).toContain('canvas-settle');
    expect(container.querySelector('.canvas-arrive')).toBeNull();
  });

  it('REQ-355: moving a card by hand never glides, and Tidy putting it back does', async () => {
    const { container } = render(<Pinning definition={triage} />);
    await screen.findByText('classify');
    const moved = card(container, 'classify');
    await waitFor(() => {
      expect(moved.style.transform).not.toBe('');
    });
    const home = moved.style.transform;
    moved.focus();
    fireEvent.keyDown(moved, { key: 'Enter' });
    fireEvent.keyDown(moved, { key: 'ArrowRight' });
    await waitFor(() => {
      expect(card(container, 'classify').style.transform).not.toBe(home);
    });
    expect(box(container).className).not.toContain('canvas-settle');
    fireEvent.click(screen.getByRole('button', { name: 'Tidy' }));
    await waitFor(() => {
      expect(box(container).className).toContain('canvas-settle');
    });
  });

  it('REQ-355: the read-only graph on workflow and run pages never glides', async () => {
    const { container, rerender } = render(editor(triage, 'view'));
    await screen.findByText('classify');
    const { definition, id } = grown();
    rerender(editor(definition, 'view'));
    await waitFor(() => card(container, id));
    expect(box(container).className).not.toContain('canvas-settle');
    expect(container.querySelector('.canvas-arrive')).toBeNull();
  });

  it('REQ-355: an arrow-key move right after Tidy ends the glide, so the card steps, not slides', async () => {
    const { container } = render(<Pinning definition={triage} />);
    await screen.findByText('classify');
    const moved = card(container, 'classify');
    await waitFor(() => {
      expect(moved.style.transform).not.toBe('');
    });
    const home = moved.style.transform;
    moved.focus();
    fireEvent.keyDown(moved, { key: 'Enter' });
    fireEvent.keyDown(moved, { key: 'ArrowRight' });
    await waitFor(() => {
      expect(card(container, 'classify').style.transform).not.toBe(home);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Tidy' }));
    await waitFor(() => {
      expect(box(container).className).toContain('canvas-settle');
    });
    const again = card(container, 'classify');
    again.focus();
    fireEvent.keyDown(again, { key: 'Enter' });
    fireEvent.keyDown(again, { key: 'ArrowRight' });
    // Well before the settle's own timer would end it.
    await waitFor(
      () => {
        expect(box(container).className).not.toContain('canvas-settle');
      },
      { timeout: MOTION.base },
    );
  });

  it('REQ-355: a drafted card keeps its own stepped arrival instead of the edit fade-in', async () => {
    const { container, rerender } = render(editor(triage));
    await screen.findByText('classify');
    const { definition, id } = grown();
    rerender(
      <InsertContext.Provider value={() => undefined}>
        <Canvas
          graph={buildGraph(definition)}
          label="Builder canvas"
          mode="edit"
          arriving={new Set([id])}
        />
      </InsertContext.Provider>,
    );
    await waitFor(() => card(container, id));
    expect(card(container, id).className).toContain('describe-arrive');
    expect(card(container, id).className).not.toContain('canvas-arrive');
  });

  it('REQ-355: the cards, links and their names are the same while gliding and after it', async () => {
    const { container, rerender } = render(editor(triage));
    await screen.findByText('classify');
    const { definition, id } = grown();
    rerender(editor(definition));
    await waitFor(() => card(container, id));
    expect(box(container).className).toContain('canvas-settle');
    const during = names(container);
    const links = container.querySelectorAll('.react-flow__edge').length;
    await waitFor(() => {
      expect(box(container).className).not.toContain('canvas-settle');
    });
    expect(names(container)).toEqual(during);
    expect(container.querySelectorAll('.react-flow__edge')).toHaveLength(links);
  });
});
