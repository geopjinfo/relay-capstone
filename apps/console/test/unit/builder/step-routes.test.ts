import { describe, expect, it } from 'vitest';
import type { WorkflowDefinition } from '@relay/contract';
import { deleteSteps, type EditResult } from '../../../src/builder/edits.js';
import { pruneRoutes, routeOf, setRoute } from '../../../src/builder/step-routes.js';

const def = (ai_routes?: Record<string, string>): WorkflowDefinition => ({
  id: 'wf_routes',
  name: 'Routes',
  trigger: { type: 'manual' },
  entry: 'classify',
  limits: { max_steps: 10 },
  nodes: [
    { id: 'classify', type: 'ai', params: {}, next: 'summarise' },
    { id: 'summarise', type: 'ai', params: {}, next: 'tell' },
    { id: 'tell', type: 'notify', params: {}, next: null },
  ],
  ...(ai_routes === undefined ? {} : { ai_routes }),
});

function ok(result: EditResult): WorkflowDefinition {
  if (!result.ok) throw new Error(`${result.reason}: ${result.message}`);
  return result.definition;
}

describe('AI step routes in the builder (REQ-416 part four)', () => {
  it('REQ-416: sets and clears a step route, dropping the block once empty', () => {
    const routed = ok(setRoute(def(), 'classify', 'fast'));
    expect(routed.ai_routes).toEqual({ classify: 'fast' });
    expect(routeOf(routed, 'classify')).toBe('fast');
    expect(routeOf(routed, 'summarise')).toBeNull();
    const both = ok(setRoute(routed, 'summarise', 'smart'));
    expect(both.ai_routes).toEqual({ classify: 'fast', summarise: 'smart' });
    const moved = ok(setRoute(both, 'classify', 'smart'));
    expect(moved.ai_routes).toEqual({ summarise: 'smart', classify: 'smart' });
    const cleared = ok(setRoute(ok(setRoute(moved, 'classify', null)), 'summarise', null));
    expect(Object.hasOwn(cleared, 'ai_routes')).toBe(false);
  });

  it('REQ-416: only an AI step that exists can take a route', () => {
    expect(setRoute(def(), 'tell', 'fast')).toMatchObject({ ok: false, reason: 'invalid_type' });
    expect(setRoute(def(), 'ghost', 'fast')).toMatchObject({ ok: false, reason: 'unknown_node' });
  });

  it('REQ-416: deleting a routed step deletes its route, so publish never sees a stray entry', () => {
    const routed = def({ classify: 'fast', summarise: 'smart' });
    const prunedAfter = (ids: string[]) => pruneRoutes(ok(deleteSteps(routed, ids)));
    expect(prunedAfter(['classify']).ai_routes).toEqual({ summarise: 'smart' });
    expect(Object.hasOwn(prunedAfter(['classify', 'summarise']), 'ai_routes')).toBe(false);
  });

  it('REQ-416: pruning keeps the same object when nothing is stray, and own keys only', () => {
    const clean = def({ classify: 'fast' });
    expect(pruneRoutes(clean)).toBe(clean);
    expect(pruneRoutes(def({ tell: 'fast', classify: 'fast' })).ai_routes).toEqual({
      classify: 'fast',
    });
    expect(routeOf(def({ classify: 'fast' }), 'constructor')).toBeNull();
  });
});
