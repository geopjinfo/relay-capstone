import { describe, expect, it } from 'vitest';
import { setParam } from '../../../src/builder/edits.js';
import { buildGraph } from '../../../src/builder/graph-model.js';
import { keepUnchanged, sameValue } from '../../../src/builder/stable-graph.js';
import { workflowFor } from '../../support/fixtures.js';

const triage = workflowFor('wf_support_triage').definition;

function edited(id: string, key: string, value: unknown) {
  const result = setParam(triage, id, key, value);
  if (!result.ok) throw new Error(result.message);
  return result.definition;
}

describe('keeping an unchanged graph (REQ-326)', () => {
  it('REQ-326: a settings edit that no card shows gives back the same graph object', () => {
    const before = buildGraph(triage);
    const after = buildGraph(edited('notify_support', 'message', 'Changed text'));
    expect(after).not.toBe(before);
    expect(keepUnchanged(before, after)).toBe(before);
  });

  it('REQ-326: a changed card is replaced and every other card and edge stays the same object', () => {
    const before = buildGraph(triage);
    const after = buildGraph(triage, undefined, { route: 'Is it a refund?' });
    const kept = keepUnchanged(before, after);
    expect(kept).not.toBe(before);
    const route = kept.nodes.find((n) => n.id === 'route');
    expect(route?.data.name).toBe('Is it a refund?');
    expect(route).not.toBe(before.nodes.find((n) => n.id === 'route'));
    for (const node of kept.nodes.filter((n) => n.id !== 'route')) {
      expect(node).toBe(before.nodes.find((n) => n.id === node.id));
    }
    expect(kept.edges).toBe(before.edges);
  });

  it('REQ-326: a change to where a step goes changes the edges', () => {
    const before = buildGraph(triage);
    const after = buildGraph({
      ...triage,
      nodes: triage.nodes.map((n) => (n.id === 'classify' ? { ...n, next: null } : n)),
    });
    const kept = keepUnchanged(before, after);
    expect(kept).not.toBe(before);
    expect(kept.edges).toEqual(after.edges);
    expect(kept.nodes.map((n) => n.id)).toEqual(after.nodes.map((n) => n.id));
  });

  it('REQ-326: a reordered list of cards is a change, even with the same cards', () => {
    const before = buildGraph(triage);
    const swapped = { ...before, nodes: [...before.nodes].reverse() };
    expect(keepUnchanged(before, swapped).nodes.map((n) => n.id)).toEqual(
      swapped.nodes.map((n) => n.id),
    );
  });

  it('REQ-326: values compare deeply, and arrays never equal objects', () => {
    expect(sameValue({ a: [1, { b: 'x' }] }, { a: [1, { b: 'x' }] })).toBe(true);
    expect(sameValue({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(sameValue([], {})).toBe(false);
    expect(sameValue(Number.NaN, Number.NaN)).toBe(true);
    expect(sameValue(null, {})).toBe(false);
    // Not plain data, so never taken as unchanged.
    expect(sameValue(new Set([1]), new Set([2]))).toBe(false);
    expect(sameValue(new Date(0), new Date(1))).toBe(false);
  });
});
