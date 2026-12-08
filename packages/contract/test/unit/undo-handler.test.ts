import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  loadCatalog,
  parseDefinition,
  planNextStep,
  runCondition,
  validateDefinition,
  type GateRow,
  type TemplateScope,
} from '@relay/engine';
import {
  compileUndoHandler,
  fromHandlerTemplate,
  readUndoHandler,
  toHandlerTemplate,
  type UndoAction,
  type UndoHandlerInput,
  type UndoSource,
} from '../../src/undo-handler.js';

const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const requiresApproval = (type: string): boolean => {
  const known = catalog.nodeTypes.find((t) => t === type);
  return known !== undefined && catalog.node(known).requiresApproval;
};

// charge, then a branch: a big order books a shipment, a small one emails; both then confirm.
const SOURCE: UndoSource = {
  id: 'wf_order',
  name: 'Order',
  entry: 'charge',
  nodes: [
    {
      id: 'charge',
      type: 'http_request',
      params: { method: 'POST', url: 'https://pay.example.test/charges' },
      next: 'is_big',
    },
    {
      id: 'is_big',
      type: 'condition',
      params: { left: '{{trigger.body.amount}}', op: 'greater_than', right: '100' },
      on_true: 'ship',
      on_false: 'mail',
    },
    {
      id: 'ship',
      type: 'http_request',
      params: { method: 'POST', url: 'https://ship.example.test/shipments' },
      next: 'confirm',
    },
    {
      id: 'mail',
      type: 'notify',
      params: { channel: 'email', to: '{{trigger.body.email}}', message: 'ok' },
      next: 'confirm',
    },
    {
      id: 'confirm',
      type: 'notify',
      params: { channel: 'chat', to: '#orders', message: 'done' },
      next: null,
    },
  ],
};

const SHIP_UNDO: UndoAction = {
  type: 'http_request',
  params: {
    method: 'DELETE',
    url: 'https://ship.example.test/shipments/{{nodes.ship.output.body.id}}',
    headers: { Authorization: { $secret: 'SHIP_TOKEN' } },
  },
};
const MAIL_UNDO: UndoAction = {
  type: 'notify',
  params: {
    channel: 'email',
    to: '{{trigger.body.email}}',
    message: 'Sorry, your order {{nodes.charge.output.body.id}} was cancelled',
  },
};

const UNDOS: Record<string, UndoAction> = {
  charge: {
    type: 'order_action',
    params: {
      action: 'refund',
      order_id: '{{ nodes.charge.output.body.id }}',
      amount_usd: 250,
    },
  },
  ship: SHIP_UNDO,
  mail: MAIL_UNDO,
};

function compile(undos = UNDOS) {
  const res = compileUndoHandler(SOURCE, undos, { id: 'wf_order_undo', requiresApproval });
  if (!res.ok) throw new Error(`refused: ${res.reason}`);
  return res;
}

/** The handler's input as the failure router builds it, for a run where `nodes` succeeded. */
function failedRun(outputs: Readonly<Record<string, unknown>>) {
  return {
    failed_run: {
      id: 'run_src',
      workflow_id: 'wf_order',
      error_code: 'http_error',
      node_id: 'confirm',
      failed_at: '2026-12-08T00:00:00.000Z',
      input: { amount: 250, email: 'a@example.test' },
      succeeded_nodes: Object.keys(outputs),
      steps: Object.fromEntries(
        Object.entries(outputs).map(([id, output], i) => [id, { step_seq: i + 1, output }]),
      ),
    },
  };
}

/** Runs the handler with the engine's own planner and condition, approving every gate. */
function walk(definition: unknown, body: unknown) {
  const parsed = parseDefinition(definition);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  const nodes: Record<string, { output: unknown }> = {};
  const scope: TemplateScope = { trigger: { body }, nodes };
  const sent: { node: string; input: Readonly<Record<string, unknown>>; key: string | null }[] = [];
  const asked: string[] = [];
  let gate: GateRow | null = null;
  let current: string | null = parsed.definition.entry;
  let executed = 0;
  for (;;) {
    const out = planNextStep({
      runId: 'run_handler',
      definition: parsed.definition,
      catalog,
      stepsExecuted: executed,
      currentNodeId: current,
      openStep: null,
      scope,
      stepCeiling: 1000,
      latestGate: gate,
      lastSensitiveStepSeq: null,
    });
    if (out.kind === 'finished') return { sent, asked, failed: null };
    if (out.kind !== 'step') throw new Error(`unexpected ${out.kind}`);
    const p = out.planned;
    executed += 1;
    if (p.result !== undefined && p.result.kind === 'failed') {
      return { sent, asked, failed: { node: p.node.id, code: p.result.error.code } };
    }
    let next: string | null;
    if (p.nodeType === 'condition') {
      const r = runCondition(p);
      if (r.kind !== 'succeeded') throw new Error(`condition ${p.node.id} failed`);
      next = r.next ?? null;
    } else if (p.nodeType === 'approval') {
      asked.push(p.node.id);
      gate = {
        approvalId: `apr_${p.node.id}`,
        runId: 'run_handler',
        nodeId: p.node.id,
        stepSeq: p.stepSeq,
        status: 'approved',
      };
      next = p.node.next ?? null;
    } else {
      sent.push({ node: p.node.id, input: p.input, key: p.idempotencyKey });
      next = p.node.next ?? null;
    }
    nodes[p.node.id] = { output: {} };
    current = next;
  }
}

describe('undo handler (REQ-583)', () => {
  it('REQ-583: undoes what succeeded, newest first, each as its own keyed step', () => {
    const { definition, order } = compile();
    // Run order puts charge before both branches; the two branches never run together.
    expect(order).toEqual(['ship', 'mail', 'charge']);
    const big = walk(
      definition,
      failedRun({
        charge: { body: { id: 'ch_1' } },
        is_big: { result: true },
        ship: { body: { id: 'sh_9' } },
      }),
    );
    expect(big.failed).toBeNull();
    expect(big.sent.map((s) => s.node)).toEqual(['undo_ship', 'undo_charge']);
    expect(big.sent[0]?.input).toMatchObject({
      method: 'DELETE',
      url: 'https://ship.example.test/shipments/sh_9',
      headers: { Authorization: { $secret: 'SHIP_TOKEN' } },
    });
    expect(big.sent[1]?.input).toEqual({ action: 'refund', order_id: 'ch_1', amount_usd: 250 });
    // Each undo is an ordinary side effect with its own {run_id}:{step_seq} key.
    const keys = big.sent.map((s) => s.key);
    expect(new Set(keys).size).toBe(2);
    for (const key of keys) expect(key).toMatch(/^run_handler:\d+$/);

    const small = walk(definition, failedRun({ charge: { body: { id: 'ch_2' } }, mail: {} }));
    expect(small.sent.map((s) => s.node)).toEqual(['undo_mail', 'undo_charge']);
    expect(small.sent[0]?.input['message']).toBe('Sorry, your order ch_2 was cancelled');

    const nothing = walk(definition, failedRun({}));
    expect(nothing.sent).toEqual([]);
  });

  it('REQ-583: a sensitive undo waits for its own approval, and one can be asked for', () => {
    const { definition } = compile({
      ...UNDOS,
      ship: {
        ...SHIP_UNDO,
        approval: { message: 'Cancel shipment {{nodes.ship.output.body.id}}?' },
      },
    });
    const run = walk(
      definition,
      failedRun({ charge: { body: { id: 'ch_1' } }, ship: { body: { id: 'sh_9' } } }),
    );
    expect(run.asked).toEqual(['undo_approve_ship', 'undo_approve_charge']);
    expect(run.sent.map((s) => s.node)).toEqual(['undo_ship', 'undo_charge']);
    const gate = definition.nodes.find((n) => n.id === 'undo_approve_ship');
    expect(gate?.params?.['message']).toBe(
      'Cancel shipment {{trigger.body.failed_run.steps.ship.output.body.id}}?',
    );
    // Without its approval the refund would be refused by the engine's own gate check.
    const noGate = compileUndoHandler(SOURCE, UNDOS, {
      id: 'wf_x',
      requiresApproval: () => false,
    });
    if (!noGate.ok) throw new Error('refused');
    const blocked = walk(noGate.definition, failedRun({ charge: { body: { id: 'ch_1' } } }));
    expect(blocked.sent).toEqual([]);
    expect(blocked.failed?.node).toBe('undo_charge');
  });

  it('REQ-583: the handler passes publish validation as an on_failure workflow', () => {
    const { definition } = compile();
    const parsed = parseDefinition(definition);
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    const res = validateDefinition(parsed.definition, catalog, { failureRouting: true });
    expect(res.ok ? [] : res.errors).toEqual([]);
    expect(definition.trigger).toEqual({ type: 'on_failure' });
    expect(definition.limits.max_steps).toBe(definition.nodes.length);
  });

  it('REQ-583: an id that merely contains another never passes its check', () => {
    const src: UndoSource = {
      id: 'wf_ids',
      entry: 'a',
      nodes: [
        {
          id: 'a',
          type: 'notify',
          params: { channel: 'chat', to: '#x', message: 'a' },
          next: 'aa',
        },
        {
          id: 'aa',
          type: 'notify',
          params: { channel: 'chat', to: '#x', message: 'b' },
          next: null,
        },
      ],
    };
    const undo: UndoAction = {
      type: 'notify',
      params: { channel: 'chat', to: '#x', message: 'undo' },
    };
    const res = compileUndoHandler(
      src,
      { a: undo, aa: undo },
      { id: 'wf_ids_undo', requiresApproval },
    );
    if (!res.ok) throw new Error('refused');
    expect(walk(res.definition, failedRun({ aa: {} })).sent.map((s) => s.node)).toEqual([
      'undo_aa',
    ]);
    expect(walk(res.definition, failedRun({ a: {} })).sent.map((s) => s.node)).toEqual(['undo_a']);
  });

  it('REQ-583: where branches meet again, the later node is still undone first', () => {
    const say = (id: string, next: string | null) => ({
      id,
      type: 'notify',
      params: { channel: 'chat', to: '#x', message: id },
      next,
    });
    // True: ship. False: mail, then ship. Either way ship is newer than mail.
    const src: UndoSource = {
      id: 'wf_meet',
      entry: 'c',
      nodes: [
        {
          id: 'c',
          type: 'condition',
          params: { left: '{{trigger.body.x}}', op: 'equals', right: '1' },
          on_true: 'ship',
          on_false: 'mail',
        },
        say('mail', 'ship'),
        say('ship', 'confirm'),
        say('confirm', null),
      ],
    };
    const undo: UndoAction = {
      type: 'notify',
      params: { channel: 'chat', to: '#x', message: 'u' },
    };
    const res = compileUndoHandler(
      src,
      { mail: undo, ship: undo },
      { id: 'wf_meet_undo', requiresApproval },
    );
    if (!res.ok) throw new Error(res.reason);
    expect(res.order).toEqual(['ship', 'mail']);
    expect(walk(res.definition, failedRun({ mail: {}, ship: {} })).sent.map((s) => s.node)).toEqual(
      ['undo_ship', 'undo_mail'],
    );
  });

  it('REQ-583: the default approval says that rejecting stops the remaining undos', () => {
    const { definition } = compile();
    expect(definition.nodes.find((n) => n.id === 'undo_approve_charge')?.params?.['message']).toBe(
      'Undo charge of failed run {{trigger.body.failed_run.id}}? Rejecting stops the undos still to run.',
    );
  });

  it('REQ-583: templates are rewritten to the failed run, everything else kept', () => {
    expect(toHandlerTemplate('{{ trigger.body.x.y }} and {{nodes.n1.output}}')).toBe(
      '{{trigger.body.failed_run.input.x.y}} and {{trigger.body.failed_run.steps.n1.output}}',
    );
    // Not a data path, or not one of the two roots: left for publish to judge.
    expect(toHandlerTemplate('{{a + b}} {{nodes.n1.input}} plain')).toBe(
      '{{a + b}} {{nodes.n1.input}} plain',
    );
  });

  it('REQ-583: refuses no undos, an unknown node, an unreachable node and an id a template cannot name', () => {
    const undo = MAIL_UNDO;
    const opts = { id: 'wf_r', requiresApproval };
    expect(compileUndoHandler(SOURCE, {}, opts)).toEqual({ ok: false, reason: 'no_undos' });
    expect(compileUndoHandler(SOURCE, { nope: undo }, opts)).toEqual({
      ok: false,
      reason: 'unknown_node',
      nodeId: 'nope',
    });
    const island: UndoSource = {
      ...SOURCE,
      nodes: [...SOURCE.nodes, { id: 'island', type: 'notify', params: {}, next: null }],
    };
    expect(compileUndoHandler(island, { island: undo }, opts)).toEqual({
      ok: false,
      reason: 'unreachable_node',
      nodeId: 'island',
    });
    const dotted: UndoSource = {
      ...SOURCE,
      entry: 'a.b',
      nodes: [{ id: 'a.b', type: 'notify', params: {}, next: null }],
    };
    expect(compileUndoHandler(dotted, { 'a.b': undo }, opts)).toEqual({
      ok: false,
      reason: 'bad_id',
      nodeId: 'a.b',
    });
    // `"q"` would match inside the JSON form of `p"q`, so a quote or backslash is refused.
    for (const id of ['p"q', 'p\\q']) {
      const quoted: UndoSource = {
        ...SOURCE,
        entry: id,
        nodes: [{ id, type: 'notify', params: {}, next: null }],
      };
      expect(compileUndoHandler(quoted, { [id]: undo }, opts)).toEqual({
        ok: false,
        reason: 'bad_id',
        nodeId: id,
      });
    }
    // Node x's check and node check_x's undo would share an id.
    const clash: UndoSource = {
      ...SOURCE,
      entry: 'x',
      nodes: [
        { id: 'x', type: 'notify', params: {}, next: 'check_x' },
        { id: 'check_x', type: 'notify', params: {}, next: null },
      ],
    };
    expect(compileUndoHandler(clash, { x: undo, check_x: undo }, opts)).toEqual({
      ok: false,
      reason: 'id_collision',
      nodeId: 'undo_check_x',
    });
  });
});

describe('reading undos back from a handler (REQ-583 part two)', () => {
  it('REQ-583: a compiled handler reads back as the undos it was compiled from', () => {
    const asked = {
      ...UNDOS,
      ship: { ...SHIP_UNDO, approval: { message: 'Cancel {{nodes.ship.output.body.id}}?' } },
    };
    const { definition } = compile(asked);
    const read = readUndoHandler(definition);
    if (!read.ok) throw new Error(`refused: ${read.reason}`);
    expect(read.undos).toEqual({
      // Spaces inside the braces don't survive; the path does.
      charge: {
        type: 'order_action',
        params: { action: 'refund', order_id: '{{nodes.charge.output.body.id}}', amount_usd: 250 },
      },
      ship: asked.ship,
      mail: MAIL_UNDO,
    });
    // The secret reference comes back exactly as written.
    expect(read.undos['ship']?.params['headers']).toEqual({
      Authorization: { $secret: 'SHIP_TOKEN' },
    });
    // Compiling what was read gives the same handler back, node for node.
    expect(compile(read.undos).definition).toEqual(definition);
  });

  it('REQ-583: an approval only the undo type asked for reads back as no approval', () => {
    const { definition } = compile();
    // order_action needs approval, so the handler has one with the default message.
    expect(definition.nodes.some((n) => n.id === 'undo_approve_charge')).toBe(true);
    const read = readUndoHandler(definition);
    if (!read.ok) throw new Error(`refused: ${read.reason}`);
    expect(read.undos['charge']?.approval).toBeUndefined();
  });

  it('REQ-583: maps handler templates back to the source, and leaves other paths alone', () => {
    for (const text of [
      'order {{nodes.charge.output.body.id}} for {{trigger.body.email}}',
      '{{nodes.charge.status}} {{run.id}}',
      '{{trigger.body}}',
    ]) {
      expect(fromHandlerTemplate(toHandlerTemplate(text))).toEqual({ ok: true, text });
    }
    // A failed-run field a source can't name means the handler wasn't compiled from one.
    expect(fromHandlerTemplate('{{trigger.body.failed_run.error_code}}')).toEqual({ ok: false });
  });

  it('REQ-583: a handler edited by hand is not read as undos', () => {
    const { definition } = compile();
    const nodes = definition.nodes;
    const cases: UndoHandlerInput[] = [
      // An extra step.
      { ...definition, nodes: [...nodes, { id: 'extra', type: 'delay', params: {}, next: null }] },
      // A check that reads something else.
      {
        ...definition,
        nodes: nodes.map((n) =>
          n.id === 'undo_check_ship' ? { ...n, params: { ...n.params, right: '"mail"' } } : n,
        ),
      },
      // An undo whose template names a failed-run field the source can't write.
      {
        ...definition,
        nodes: nodes.map((n) =>
          n.id === 'undo_mail'
            ? { ...n, params: { ...n.params, message: '{{trigger.body.failed_run.error_code}}' } }
            : n,
        ),
      },
      // Not an on_failure workflow.
      { ...definition, trigger: { type: 'manual' } },
    ];
    for (const c of cases)
      expect(readUndoHandler(c)).toMatchObject({ ok: false, reason: 'not_compiled' });
    expect(readUndoHandler({ ...definition, nodes: [] })).toMatchObject({ ok: false });
  });
});
