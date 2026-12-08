import { describe, expect, it } from 'vitest';
import { WorkflowDefinition } from '@relay/contract';
import { compileUndoHandler, readUndoHandler, type UndoAction } from '@relay/contract/undo-handler';
import {
  canonical,
  handlerIdFor,
  undoModeOf,
  undoSaveOf,
  withUndoRouting,
  type StoredHandler,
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
const ROUTED: WorkflowDefinition = { ...SOURCE, on_failure: { workflow_id: 'wf_order_undo' } };
const needsApproval = (type: string): boolean => type === 'order_action';

const MAIL_FIX: UndoAction = {
  type: 'notify',
  params: { channel: 'email', to: '{{trigger.body.email}}', message: 'Ignore the last mail' },
};

function compiled(undos: Record<string, UndoAction>) {
  const res = compileUndoHandler(SOURCE, undos, {
    id: 'wf_order_undo',
    requiresApproval: needsApproval,
  });
  if (!res.ok) throw new Error(res.reason);
  return { ...res.definition, nodes: [...res.definition.nodes] };
}

const stored = (definition: StoredHandler['definition'], published = true): StoredHandler => ({
  definition,
  published,
});

describe('undo actions in the builder (REQ-583 part two)', () => {
  it('REQ-583: the handler id is the source id with _undo, and none fits past the id limit', () => {
    expect(handlerIdFor('wf_order')).toBe('wf_order_undo');
    expect(handlerIdFor('w'.repeat(95))).toBe(`${'w'.repeat(95)}_undo`);
    expect(handlerIdFor('w'.repeat(96))).toBeNull();
  });

  it('REQ-583: undos are offered only with failure routing on and no other handler in the way', () => {
    const none = { kind: 'loaded', workflow: null } as const;
    expect(undoModeOf(SOURCE, SOURCE, false, none, needsApproval)).toEqual({ kind: 'off' });
    expect(undoModeOf(SOURCE, SOURCE, true, { kind: 'loading' }, needsApproval)).toEqual({
      kind: 'loading',
    });
    expect(undoModeOf(SOURCE, SOURCE, true, { kind: 'failed' }, needsApproval)).toEqual({
      kind: 'failed',
    });
    // The catalog decides which undos ask first, so nothing is read before it loads.
    expect(undoModeOf(SOURCE, SOURCE, true, none, null)).toEqual({ kind: 'loading' });
    expect(undoModeOf(SOURCE, SOURCE, true, none, needsApproval)).toEqual({
      kind: 'ours',
      handlerId: 'wf_order_undo',
      saved: {},
      handler: null,
    });
    // Another workflow already handles failures: leave it alone.
    expect(
      undoModeOf(
        SOURCE,
        { ...SOURCE, on_failure: { workflow_id: 'wf_alerts' } },
        true,
        none,
        needsApproval,
      ),
    ).toEqual({
      kind: 'other',
      handlerId: 'wf_alerts',
    });
    // Our handler, compiled: its undos are what the builder starts from.
    const handler = stored(compiled({ charge: REFUND }));
    const mode = undoModeOf(
      ROUTED,
      ROUTED,
      true,
      { kind: 'loaded', workflow: handler },
      needsApproval,
    );
    expect(mode).toMatchObject({ kind: 'ours', saved: { charge: REFUND }, handler });
    // Not routed to it: the handler is idle and its undos aren't in force.
    expect(
      undoModeOf(SOURCE, SOURCE, true, { kind: 'loaded', workflow: handler }, needsApproval),
    ).toMatchObject({ kind: 'ours', saved: {} });
    // Idle and naming a step deleted since: nothing runs it, so the builder may write over it.
    const gone = { ...SOURCE, nodes: SOURCE.nodes.slice(1), entry: 'mail' };
    expect(
      undoModeOf(gone, gone, true, { kind: 'loaded', workflow: handler }, needsApproval),
    ).toMatchObject({ kind: 'ours', saved: {} });
    // After a publish the saved source routes to the handler while the edit history never held
    // that on_failure: the saved routing decides, so the undos stay.
    expect(
      undoModeOf(ROUTED, SOURCE, true, { kind: 'loaded', workflow: handler }, needsApproval),
    ).toMatchObject({ kind: 'ours', saved: { charge: REFUND } });
    // A handler just written from the edit, before the source itself is saved, is still ours.
    const added: WorkflowDefinition = {
      ...SOURCE,
      nodes: [
        {
          id: 'charge',
          type: 'http_request',
          params: { method: 'POST', url: 'https://pay.example.test/charges' },
          next: 'refund_mail',
        },
        { id: 'refund_mail', type: 'notify', params: { message: 'refunded' }, next: 'mail' },
        ...SOURCE.nodes.slice(1),
      ],
    };
    const fresh = compileUndoHandler(
      added,
      { refund_mail: MAIL_FIX },
      {
        id: 'wf_order_undo',
        requiresApproval: needsApproval,
      },
    );
    if (!fresh.ok) throw new Error(fresh.reason);
    expect(
      undoModeOf(
        SOURCE,
        added,
        true,
        { kind: 'loaded', workflow: stored(fresh.definition, false) },
        needsApproval,
      ),
    ).toMatchObject({ kind: 'ours', saved: {} });
  });

  it('REQ-583: a handler changed by hand is left alone, even when it reads back cleanly', () => {
    const handler = compiled({ charge: REFUND, mail: MAIL_FIX });
    const edited = (definition: ReturnType<typeof compiled>) =>
      undoModeOf(
        ROUTED,
        ROUTED,
        true,
        { kind: 'loaded', workflow: stored(definition) },
        needsApproval,
      );
    const gone = { kind: 'edited', handlerId: 'wf_order_undo' };
    expect(
      edited({ ...handler, nodes: [...handler.nodes, { id: 'x', type: 'delay', next: null }] }),
    ).toEqual(gone);
    // A template reaching the handler's own input instead of the failed run's.
    expect(
      edited({
        ...handler,
        nodes: handler.nodes.map((n) =>
          n.id === 'undo_charge'
            ? { ...n, params: { ...n.params, url: 'https://pay.example.test/{{trigger.body.x}}' } }
            : n,
        ),
      }),
    ).toEqual(gone);
    // The chain reordered: the compiler would undo mail first.
    const checks = handler.nodes.filter((n) => n.type === 'condition').map((n) => n.id);
    expect(checks).toEqual(['undo_check_mail', 'undo_check_charge']);
    const relink = (n: (typeof handler.nodes)[number]) => {
      const charge = n.id.endsWith('_charge');
      const to = (id: string | null | undefined) =>
        charge ? (id ?? 'undo_check_mail') : id === 'undo_check_charge' ? null : id;
      return {
        ...n,
        ...(n.type === 'condition' ? { on_false: to(n.on_false) } : { next: to(n.next) }),
      };
    };
    const reordered = { ...handler, entry: 'undo_check_charge', nodes: handler.nodes.map(relink) };
    // It still reads back as undos; only compiling them again shows it isn't ours.
    expect(readUndoHandler(reordered).ok).toBe(true);
    expect(edited(reordered)).toEqual(gone);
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
    expect(save).toMatchObject({ kind: 'save', write: 'create' });
    if (save.kind !== 'save') throw new Error('no save');
    expect(save.handler.nodes.map((n) => n.id)).toEqual(['undo_check_charge', 'undo_charge']);
    expect(save.handler.trigger).toEqual({ type: 'on_failure' });
    // The same undos compile to the same key, so a retry can tell what already went out.
    expect(undoSaveOf(SOURCE, { charge: REFUND }, 'wf_order_undo', needsApproval, null)).toEqual(
      save,
    );
    const saved = compiled({ charge: REFUND });
    // The handler as saved and published, compiled again from the same undos: nothing to send.
    expect(
      undoSaveOf(SOURCE, { charge: REFUND }, 'wf_order_undo', needsApproval, stored(saved)),
    ).toEqual({ kind: 'unchanged' });
    // Stored but still a draft: only the publish is left.
    expect(
      undoSaveOf(SOURCE, { charge: REFUND }, 'wf_order_undo', needsApproval, stored(saved, false)),
    ).toMatchObject({ kind: 'save', write: 'none' });
    // A changed undo updates the existing handler.
    expect(
      undoSaveOf(
        SOURCE,
        { charge: { ...REFUND, params: { ...REFUND.params, method: 'POST' } } },
        'wf_order_undo',
        needsApproval,
        stored(saved),
      ),
    ).toMatchObject({ kind: 'save', write: 'update' });
    // No undos: nothing to save; the source just stops routing to the handler.
    expect(undoSaveOf(SOURCE, {}, 'wf_order_undo', needsApproval, null)).toEqual({
      kind: 'unchanged',
    });
  });

  it('REQ-583: a stored handler matches whatever key order the database hands back', () => {
    const saved = compiled({ charge: REFUND });
    // jsonb keeps its own key order (shorter keys first), not the order they were written in.
    const reversed: unknown = JSON.parse(JSON.stringify(saved), (_key, v: unknown) =>
      v !== null && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).reverse())
        : v,
    );
    expect(JSON.stringify(reversed)).not.toBe(JSON.stringify(saved));
    expect(canonical(reversed)).toBe(canonical(saved));
    const handler = WorkflowDefinition.parse(reversed);
    expect(
      undoSaveOf(SOURCE, { charge: REFUND }, 'wf_order_undo', needsApproval, stored(handler)),
    ).toEqual({ kind: 'unchanged' });
    expect(
      undoModeOf(
        ROUTED,
        ROUTED,
        true,
        { kind: 'loaded', workflow: stored(handler) },
        needsApproval,
      ),
    ).toMatchObject({ kind: 'ours', saved: { charge: REFUND } });
  });

  it('REQ-583: an approval with no message blocks the save', () => {
    expect(
      undoSaveOf(
        SOURCE,
        { charge: { ...REFUND, approval: { message: '  ' } } },
        'wf_order_undo',
        needsApproval,
        null,
      ),
    ).toEqual({
      kind: 'refused',
      message:
        'The undo of charge can’t be saved: its approval needs a message for the person asked.',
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
