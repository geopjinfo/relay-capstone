import type { WorkflowDefinition } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { linkKey, settleAfter, STILL } from '../../../src/builder/canvas-motion.js';
import { insertStep } from '../../../src/builder/edits.js';
import { buildGraph, type Graph } from '../../../src/builder/graph-model.js';
import { layoutGraph } from '../../../src/builder/layout.js';
import { workflowFor } from '../../support/fixtures.js';

const triage = workflowFor('wf_support_triage').definition;
const laid = (d: WorkflowDefinition): Graph => layoutGraph(buildGraph(d));

function inserted(): { definition: WorkflowDefinition; id: string } {
  const result = insertStep(triage, { from: 'classify', port: 'next' }, { type: 'delay' });
  if (!result.ok || result.id === undefined) throw new Error('insert failed');
  return { definition: result.definition, id: result.id };
}

describe('canvas motion (REQ-355)', () => {
  it('REQ-355: an inserted step is a new card, its links are new, and the cards below it move', () => {
    const before = laid(triage);
    const { definition, id } = inserted();
    const after = laid(definition);
    const s = settleAfter(STILL, before, after);
    expect(s.n).toBe(1);
    expect([...s.cards]).toEqual([id]);
    // The link into the new step keeps its id but changes target, so it counts as new.
    const into = after.edges.find((e) => e.source === 'classify' && e.target === id);
    const out = after.edges.find((e) => e.source === id);
    expect(into && out).toBeTruthy();
    expect([...s.links].sort()).toEqual([into, out].flatMap((e) => (e ? [linkKey(e)] : [])).sort());
  });

  it('REQ-355: a deleted step moves the cards that close the gap, with no new card', () => {
    const { definition } = inserted();
    const s = settleAfter(STILL, laid(definition), laid(triage));
    expect(s).toMatchObject({ n: 1, glide: true });
    expect(s.cards.size).toBe(0);
  });

  it('REQ-355: cards put back by Tidy count as moved', () => {
    const before = laid(triage);
    const dragged = {
      ...before,
      nodes: before.nodes.map((n) =>
        n.id === 'classify' ? { ...n, position: { x: n.position.x + 48, y: n.position.y } } : n,
      ),
    };
    const s = settleAfter(STILL, dragged, before);
    expect(s).toMatchObject({ n: 1 });
    expect(s.cards.size + s.links.size).toBe(0);
  });

  it('REQ-355: a redraw that moves, adds and removes nothing keeps the last settle', () => {
    const graph = laid(triage);
    const again = laid(triage);
    const prev = settleAfter(STILL, laid(inserted().definition), graph);
    expect(settleAfter(prev, graph, again)).toBe(prev);
  });

  it('REQ-355: a card added where nothing else moves fades in without hiding the links', () => {
    const before = laid(triage);
    const first = before.nodes[0];
    if (first === undefined) throw new Error('no cards');
    const note = { ...first, id: 'note:1', type: 'note' as const, position: { x: 900, y: 0 } };
    const s = settleAfter(STILL, before, { ...before, nodes: [...before.nodes, note] });
    expect(s).toMatchObject({ n: 1, glide: false });
    expect([...s.cards]).toEqual(['note:1']);
  });
});
