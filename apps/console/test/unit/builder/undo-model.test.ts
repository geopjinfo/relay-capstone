import { describe, expect, it } from 'vitest';
import type { WorkflowDefinition } from '@relay/contract';
import { compileUndoHandler, type UndoAction } from '@relay/contract/undo-handler';
import {
  handlerIdFor,
  undoModeOf,
  undoSaveOf,
  withUndoRouting,
} from '../../../src/builder/undo-model.js';

const SOURCE: WorkflowDefinition = {
  id: 'wf_order',
  name: 'Order',
  trigger: { type: 'manual' },
  entry: 'charge',
  limits: { max_steps: 5 },
  nodes: [
    {
      id: 'charge',
      type: 'http_request',
      params: { method: 'POST', url: 'https://pay.example.test/charges' },
      next: 'mail',
    },
    {
      id: 'mail',
      type: 'notify',
      params: { channel: 'email', to: '{{trigger.body.email}}', message: 'ok' },
      next: null,
    },
  ],
};
const REFUND: UndoAction = {
  type: 'http_request',
  params: {
    method: 'DELETE',
    url: 'https://pay.example.test/charges/{{nodes.charge.output.body.id}}',
  },
};
const needsApproval = (type: string): boolean => type === 'order_action';

function compiled(undos: Record<string, UndoAction>) {
  const res = compileUndoHandler(SOURCE, undos, {
    id: 'wf_order_undo',
    requiresApproval: needsApproval,
  });
  if (!res.ok) throw new Error(res.reason);
  return { ...res.definition, nodes: [...res.definition.nodes] };
}

describe('undo actions in the builder (REQ-583 part two)', () => {
  it('REQ-583: the handler id is the source id with _undo, and none fits past the id limit', () => {
    expect(handlerIdFor('wf_order')).toBe('wf_order_undo');
    expect(handlerIdFor('w'.repeat(95))).toBe(`${'w'.repeat(95)}_undo`);
    expect(handlerIdFor('w'.repeat(96))).toBeNull();
  });

  it('REQ-583: undos are offered only with failure routing on and no other handler in the way', () => {
    const ours = { kind: 'loaded', workflow: null } as const;
    expect(undoModeOf(SOURCE, false, ours)).toEqual({ kind: 'off' });
    expect(undoModeOf(SOURCE, true, { kind: 'loading' })).toEqual({ kind: 'loading' });
    expect(undoModeOf(SOURCE, true, { kind: 'failed' })).toEqual({ kind: 'failed' });
    expect(undoModeOf(SOURCE, true, ours)).toEqual({
      kind: 'ours',
      handlerId: 'wf_order_undo',
      saved: {},
      handler: null,
    });
    // Another workflow already handles failures: leave it alone.
    expect(undoModeOf({ ...SOURCE, on_failure: { workflow_id: 'wf_alerts' } }, true, ours)).toEqual(
      { kind: 'other', handlerId: 'wf_alerts' },
    );
    // Our handler, compiled: its undos are what the builder starts from.
    const handler = compiled({ charge: REFUND });
    const mode = undoModeOf({ ...SOURCE, on_failure: { workflow_id: 'wf_order_undo' } }, true, {
      kind: 'loaded',
      workflow: handler,
    });
    expect(mode).toMatchObject({ kind: 'ours', saved: { charge: REFUND }, handler });
    // Our id, but edited by hand: shown, never overwritten.
    expect(
      undoModeOf(SOURCE, true, {
        kind: 'loaded',
        workflow: { ...handler, nodes: [...handler.nodes, { id: 'x', type: 'delay', next: null }] },
      }),
    ).toEqual({ kind: 'edited', handlerId: 'wf_order_undo' });
  });

  it('REQ-583: the source routes failures to the handler while it has undos, and only then', () => {
    const routed = withUndoRouting(SOURCE, 'wf_order_undo', true);
    expect(routed.on_failure).toEqual({ workflow_id: 'wf_order_undo' });
    // Unchanged definitions come back as the same object, so checks don't run again.
    expect(withUndoRouting(routed, 'wf_order_undo', true)).toBe(routed);
    expect(withUndoRouting(SOURCE, 'wf_order_undo', false)).toBe(SOURCE);
    const cleared = withUndoRouting(routed, 'wf_order_undo', false);
    expect(Object.hasOwn(cleared, 'on_failure')).toBe(false);
    // Another handler is never touched.
    const other = { ...SOURCE, on_failure: { workflow_id: 'wf_alerts' } };
    expect(withUndoRouting(other, 'wf_order_undo', false)).toBe(other);
  });

  it('REQ-583: saving compiles the handler, and says when there is nothing new to save', () => {
    const save = undoSaveOf(SOURCE, { charge: REFUND }, 'wf_order_undo', needsApproval, null);
    expect(save).toMatchObject({ kind: 'save', create: true });
    if (save.kind !== 'save') throw new Error('no save');
    expect(save.handler.nodes.map((n) => n.id)).toEqual(['undo_check_charge', 'undo_charge']);
    expect(save.handler.trigger).toEqual({ type: 'on_failure' });
    // The handler as saved, compiled again from the same undos: nothing to send.
    expect(
      undoSaveOf(
        SOURCE,
        { charge: REFUND },
        'wf_order_undo',
        needsApproval,
        compiled({ charge: REFUND }),
      ),
    ).toEqual({ kind: 'unchanged' });
    // A changed undo updates the existing handler.
    expect(
      undoSaveOf(
        SOURCE,
        { charge: { ...REFUND, params: { ...REFUND.params, method: 'POST' } } },
        'wf_order_undo',
        needsApproval,
        compiled({ charge: REFUND }),
      ),
    ).toMatchObject({ kind: 'save', create: false });
    // No undos: nothing to save; the source just stops routing to the handler.
    expect(undoSaveOf(SOURCE, {}, 'wf_order_undo', needsApproval, null)).toEqual({
      kind: 'unchanged',
    });
  });

  it('REQ-583: an undo that cannot compile blocks the save and says which step', () => {
    const looped = {
      ...SOURCE,
      nodes: [...SOURCE.nodes, { id: 'orphan', type: 'notify', params: {}, next: null }],
    };
    expect(undoSaveOf(looped, { orphan: REFUND }, 'wf_order_undo', needsApproval, null)).toEqual({
      kind: 'refused',
      message: 'The undo of orphan can’t be saved: no path from the start reaches that step.',
    });
  });
});
