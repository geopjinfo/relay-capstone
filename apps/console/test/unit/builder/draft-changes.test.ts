import { describe, expect, it } from 'vitest';
import type { WorkflowDefinition } from '@relay/contract';
import { draftChanges } from '../../../src/builder/draft-changes.js';

const SAVED: WorkflowDefinition = {
  id: 'wf_t',
  name: 'T',
  trigger: { type: 'manual' },
  entry: 'a',
  limits: { max_steps: 20, timeout_seconds: 60, max_ai_tokens: 1000 },
  nodes: [
    { id: 'a', type: 'transform', params: { k: 1 }, next: 'b' },
    { id: 'b', type: 'transform', params: { k: 2 } },
  ],
};

describe('draft changes (REQ-323, REQ-337)', () => {
  it('REQ-337: a draft that only reorders steps matches what the server holds', () => {
    expect(draftChanges(SAVED, { ...SAVED, nodes: [...SAVED.nodes].reverse() })).toEqual([]);
  });

  it('REQ-337: a changed step param is a change, named by its step', () => {
    const [a, b] = SAVED.nodes;
    if (a === undefined || b === undefined) throw new Error('fixture');
    const rows = draftChanges(SAVED, { ...SAVED, nodes: [a, { ...b, params: { k: 3 } }] });
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows)).toContain('b');
  });

  it('REQ-337: a step whose params were set and then cleared matches one that never had any', () => {
    const [a, b] = SAVED.nodes;
    if (a === undefined || b === undefined) throw new Error('fixture');
    const bare = { ...b };
    delete bare.params;
    const saved = { ...SAVED, nodes: [a, bare] };
    expect(draftChanges(saved, { ...saved, nodes: [a, { ...bare, params: {} }] })).toEqual([]);
    expect(draftChanges({ ...saved, nodes: [a, { ...bare, params: {} }] }, saved)).toEqual([]);
    // A param that holds something is still a change.
    expect(
      draftChanges(saved, { ...saved, nodes: [a, { ...bare, params: { k: 0 } }] }),
    ).not.toEqual([]);
  });
});
