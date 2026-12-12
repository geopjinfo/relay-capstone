import { describe, expect, it } from 'vitest';
import { buildGraph, TRIGGER_ID } from '../../../src/builder/graph-model.js';
import { stepOf, workflowFor } from '../../support/fixtures.js';

const triage = workflowFor('wf_support_triage').definition;
const runaway = workflowFor('wf_runaway').definition;

function edge(graph: ReturnType<typeof buildGraph>, source: string, target: string) {
  return graph.edges.find((e) => e.source === source && e.target === target);
}

describe('builder graph model', () => {
  it('REQ-249: a trigger card, then one card per node, with next and Yes/No edges', () => {
    const graph = buildGraph(triage);
    const cards = graph.nodes.filter((n) => n.data.kind !== 'end' && n.data.kind !== 'stop');
    expect(cards.map((n) => n.id)).toEqual([
      TRIGGER_ID,
      'classify',
      'route',
      'refund_gate',
      'issue_refund',
      'notify_customer',
      'notify_support',
    ]);
    expect(graph.nodes[0]?.data).toMatchObject({ kind: 'trigger', label: 'Webhook trigger' });
    expect(edge(graph, TRIGGER_ID, 'classify')).toBeDefined();
    expect(edge(graph, 'classify', 'route')?.label).toBeUndefined();
    expect(edge(graph, 'route', 'refund_gate')?.label).toBe('Yes');
    expect(edge(graph, 'route', 'notify_support')?.label).toBe('No');
    expect(graph.nodes.find((n) => n.id === 'route')?.data.goesTo).toBe(
      'Yes: refund_gate, No: notify_support',
    );
    expect(graph.nodes.find((n) => n.id === 'notify_support')?.data.goesTo).toBe('end');
  });

  it('REQ-249: an edge back to a step already on the path is a dashed back edge', () => {
    const graph = buildGraph(runaway);
    expect(edge(graph, 'hold', 'check_order')?.data?.back).toBe(true);
    expect(edge(graph, 'hold', 'check_order')?.className).toContain('graph-edge-back');
    expect(graph.edges.filter((e) => e.data?.back === true)).toHaveLength(1);
  });

  it('REQ-249: an edge to a node the definition lacks goes to a dashed missing card', () => {
    const draft = {
      ...triage,
      nodes: triage.nodes.map((n) => (n.id === 'classify' ? { ...n, next: 'ghost' } : n)),
    };
    const graph = buildGraph(draft);
    const missing = graph.nodes.find((n) => n.data.kind === 'missing');
    expect(missing?.data.label).toBe('ghost');
    expect(edge(graph, 'classify', missing?.id ?? '')).toBeDefined();
    // Same id, two references: one card.
    const twice = {
      ...draft,
      nodes: draft.nodes.map((n) => (n.id === 'route' ? { ...n, on_false: 'ghost' } : n)),
    };
    expect(buildGraph(twice).nodes.filter((n) => n.data.kind === 'missing')).toHaveLength(1);
  });

  it('REQ-249: on a run each card carries its latest step, visits and the edges taken', () => {
    const steps = [
      stepOf({ step_seq: 1, node_id: 'check_order', type: 'http_request' }),
      stepOf({ step_seq: 2, node_id: 'is_shipped', type: 'condition' }),
      stepOf({ step_seq: 3, node_id: 'hold', type: 'delay' }),
      stepOf({ step_seq: 4, node_id: 'check_order', type: 'http_request', status: 'failed' }),
    ];
    const graph = buildGraph(runaway, { steps, selectedStep: 4 });
    const card = (id: string) => graph.nodes.find((n) => n.id === id)?.data;
    expect(card('check_order')?.visit).toEqual({ seq: 4, status: 'failed', count: 2, attempt: 1 });
    expect(card('check_order')?.current).toBe(true);
    expect(card('is_shipped')?.visit).toEqual({
      seq: 2,
      status: 'succeeded',
      count: 1,
      attempt: 1,
    });
    expect(card('is_shipped')?.current).toBe(false);
    expect(card('done')?.visit).toBeNull();
    expect(edge(graph, TRIGGER_ID, 'check_order')?.data?.taken).toBe(true);
    expect(edge(graph, 'hold', 'check_order')?.data?.taken).toBe(true);
    expect(edge(graph, 'is_shipped', 'done')?.data?.taken).toBe(false);
    expect(edge(graph, 'is_shipped', 'hold')?.className).toContain('graph-edge-taken');
  });

  it('REQ-354: a card carries its latest attempt, and only the edges into the last step are latest', () => {
    const steps = [
      stepOf({ step_seq: 1, node_id: 'check_order', type: 'http_request', attempt: 3 }),
      stepOf({ step_seq: 2, node_id: 'is_shipped', type: 'condition', output: { result: false } }),
      stepOf({ step_seq: 3, node_id: 'hold', type: 'delay' }),
    ];
    const graph = buildGraph(runaway, { steps, selectedStep: null });
    const card = (id: string) => graph.nodes.find((n) => n.id === id)?.data;
    expect(card('check_order')?.visit?.attempt).toBe(3);
    expect(card('hold')?.visit?.attempt).toBe(1);
    const latest = graph.edges.filter((e) => e.className?.includes('graph-edge-latest'));
    expect(latest.map((e) => [e.source, e.target])).toEqual([['is_shipped', 'hold']]);
    expect(edge(graph, TRIGGER_ID, 'check_order')?.className).not.toContain('graph-edge-latest');
    // A simulator overlay has no attempts: each step counts as its first.
    const simulated = buildGraph(runaway, {
      steps: [
        {
          step_seq: 1,
          node_id: 'check_order',
          type: 'http_request',
          status: 'succeeded',
          output: {},
        },
      ],
      selectedStep: null,
    });
    expect(simulated.nodes.find((n) => n.id === 'check_order')?.data.visit?.attempt).toBe(1);
    expect(
      simulated.edges
        .filter((e) => e.className?.includes('graph-edge-latest'))
        .map((e) => e.source),
    ).toEqual([TRIGGER_ID]);
    expect(buildGraph(runaway).edges.some((e) => e.className?.includes('graph-edge-latest'))).toBe(
      false,
    );
  });

  it('REQ-354: a self-loop is the latest edge each step round it, its trace name swapping', () => {
    const def = {
      ...runaway,
      entry: 'again',
      nodes: [{ id: 'again', type: 'notify', next: 'again' }],
    };
    const visits = [1, 2, 3].map((n) => stepOf({ step_seq: n, node_id: 'again', type: 'notify' }));
    const latestAt = (n: number) =>
      buildGraph(def, { steps: visits.slice(0, n), selectedStep: n }).edges.filter((e) =>
        e.className?.includes('graph-edge-latest'),
      );
    // Step 1 arrives from the trigger; from step 2 on the loop is the edge into the latest step.
    expect(latestAt(1).map((e) => e.source)).toEqual([TRIGGER_ID]);
    const second = latestAt(2);
    expect(second.map((e) => [e.source, e.target])).toEqual([['again', 'again']]);
    expect(second[0]?.data?.back).toBe(true);
    expect(second[0]?.className).toContain('graph-edge-trace-a');
    // The same edge one step on carries the other name, so the trace replays.
    const third = latestAt(3);
    expect(third.map((e) => e.id)).toEqual(second.map((e) => e.id));
    expect(third[0]?.className).toContain('graph-edge-trace-b');
    expect(third[0]?.className).not.toContain('graph-edge-trace-a');
  });

  it('REQ-249: without a run no card has a visit and no edge is taken', () => {
    const graph = buildGraph(triage);
    expect(graph.nodes.every((n) => n.data.visit === undefined)).toBe(true);
    expect(graph.edges.every((e) => e.data?.taken === false)).toBe(true);
  });

  it('REQ-249: the open step marks its node current, even an earlier visit of a loop', () => {
    const steps = [
      stepOf({ step_seq: 1, node_id: 'check_order', type: 'http_request' }),
      stepOf({ step_seq: 2, node_id: 'is_shipped', type: 'condition' }),
      stepOf({ step_seq: 3, node_id: 'hold', type: 'delay' }),
      stepOf({ step_seq: 4, node_id: 'check_order', type: 'http_request' }),
    ];
    const graph = buildGraph(runaway, { steps, selectedStep: 1 });
    expect(graph.nodes.filter((n) => n.data.current).map((n) => n.id)).toEqual(['check_order']);
  });

  it('REQ-249: a repeated node id gets its own card, marked, with its own edges', () => {
    const draft = {
      ...triage,
      nodes: [...triage.nodes, { id: 'classify', type: 'notify', next: 'notify_support' }],
    };
    const graph = buildGraph(draft);
    const copies = graph.nodes.filter((n) => n.data.label === 'classify');
    expect(copies).toHaveLength(2);
    expect(new Set(copies.map((n) => n.id)).size).toBe(2);
    expect(copies[1]?.data.duplicate).toBe(true);
    expect(new Set(graph.edges.map((e) => e.id)).size).toBe(graph.edges.length);
    expect(edge(graph, copies[1]?.id ?? '', 'notify_support')).toBeDefined();
    // Edges into the id still go to the first.
    expect(edge(graph, TRIGGER_ID, 'classify')).toBeDefined();
  });

  it('REQ-249: when both branches reach one node, only the one the condition took is taken', () => {
    const def = {
      ...triage,
      nodes: triage.nodes.map((n) =>
        n.id === 'route' ? { ...n, on_true: 'notify_support', on_false: 'notify_support' } : n,
      ),
    };
    const steps = [
      stepOf({ step_seq: 1, node_id: 'classify', type: 'ai' }),
      stepOf({ step_seq: 2, node_id: 'route', type: 'condition', output: { result: false } }),
      stepOf({ step_seq: 3, node_id: 'notify_support', type: 'notify' }),
    ];
    const graph = buildGraph(def, { steps, selectedStep: null });
    const route = graph.edges.filter((e) => e.source === 'route');
    expect(route.map((e) => [e.label, e.data?.taken])).toEqual([
      ['Yes', false],
      ['No', true],
    ]);
  });

  it('REQ-249: edges are named in words, never by internal ids', () => {
    const draft = {
      ...triage,
      nodes: triage.nodes.map((n) => (n.id === 'classify' ? { ...n, next: 'ghost' } : n)),
    };
    const names = buildGraph(draft).edges.map((e) => e.ariaLabel ?? '');
    expect(names).toContain('Webhook trigger to classify');
    expect(names).toContain('classify to missing ghost');
    expect(names).toContain('route to refund_gate, Yes');
    for (const name of names) expect(name).not.toContain('\u0000');
  });

  it("REQ-315: every path ends at an End pill, a condition's empty branch named", () => {
    const ends = buildGraph(triage).nodes.filter((n) => n.data.kind === 'end');
    expect(ends.map((n) => n.data.after)).toEqual(['notify_customer', 'notify_support']);
    const oneSided = {
      ...triage,
      nodes: triage.nodes.map((n) => (n.id === 'route' ? { ...n, on_false: null } : n)),
    };
    const graph = buildGraph(oneSided);
    const pill = graph.nodes.find((n) => n.data.after === 'route, No');
    expect(pill?.data.label).toBe('End');
    expect(edge(graph, 'route', pill?.id ?? '')?.label).toBe('No');
    expect(new Set(graph.edges.map((e) => e.id)).size).toBe(graph.edges.length);
  });

  it('REQ-315: a loop says the run stops at the step cap, keeping a branch name', () => {
    expect(edge(buildGraph(runaway), 'hold', 'check_order')?.label).toBe(
      'Loop: the run stops at 12 steps',
    );
    const branchLoop = {
      ...runaway,
      nodes: runaway.nodes.map((n) =>
        n.id === 'is_shipped' ? { ...n, on_false: 'check_order' } : n,
      ),
    };
    expect(edge(buildGraph(branchLoop), 'is_shipped', 'check_order')?.label).toBe(
      'No: loop, the run stops at 12 steps',
    );
  });

  it('REQ-320: a named branch shows its name on its edge, an edge to the End pill too', () => {
    const oneSided = {
      ...triage,
      nodes: triage.nodes.map((n) => (n.id === 'route' ? { ...n, on_false: null } : n)),
    };
    const graph = buildGraph(
      oneSided,
      undefined,
      {},
      {
        route: { on_true: 'Refund', on_false: 'Anything else' },
      },
    );
    const yes = graph.edges.find((e) => e.source === 'route' && e.data?.branch === 'Yes');
    expect(yes?.label).toBe('Refund');
    expect(yes?.ariaLabel).toMatch(/, Yes \(Refund\)$/);
    const pill = graph.nodes.find((n) => n.data.after === 'route, No');
    const end = edge(graph, 'route', pill?.id ?? '');
    expect(end?.label).toBe('Anything else');
    expect(end?.ariaLabel).toBe('route to the end, No (Anything else)');
  });

  it('REQ-316: a workflow with no entry draws the trigger leading to an End pill', () => {
    const graph = buildGraph({ ...triage, entry: '', nodes: [] });
    expect(graph.nodes.map((n) => n.data.kind)).toEqual(['trigger', 'end']);
    expect(graph.nodes[0]?.data.goesTo).toBe('end');
    expect(graph.edges.map((e) => [e.source, e.target])).toEqual([
      [TRIGGER_ID, graph.nodes[1]?.id],
    ]);
  });

  it('REQ-318: a plain step name rides on the card beside the id, and a blank one is left out', () => {
    const graph = buildGraph(triage, undefined, { refund_gate: 'Refund approval', route: '  ' });
    const data = (id: string) => graph.nodes.find((n) => n.id === id)?.data;
    expect(data('refund_gate')).toMatchObject({ label: 'refund_gate', name: 'Refund approval' });
    expect(data('route')).not.toHaveProperty('name');
    expect(data('classify')).not.toHaveProperty('name');
  });

  it('REQ-321: an AI card lists its answer keys, and only an AI card', () => {
    const graph = buildGraph(triage);
    expect(graph.nodes.find((n) => n.id === 'classify')?.data.answers).toEqual([
      'category',
      'priority',
      'summary',
    ]);
    expect(graph.nodes.filter((n) => n.data.answers !== undefined).map((n) => n.id)).toEqual([
      'classify',
    ]);
    const odd = (schema: unknown) =>
      buildGraph({
        ...triage,
        nodes: triage.nodes.map((n) =>
          n.id === 'classify' ? { ...n, params: { prompt: 'x', output_schema: schema } } : n,
        ),
      }).nodes.find((n) => n.id === 'classify')?.data.answers;
    expect(odd({ type: 'object', properties: [] })).toBeUndefined();
    expect(odd({ type: 'object' })).toBeUndefined();
    expect(odd('nope')).toBeUndefined();
  });
});

describe('edge semantics (REQ-512)', () => {
  it('REQ-512: the way on from an approval is labelled Approved, an End pill too', () => {
    const graph = buildGraph(triage);
    const on = edge(graph, 'refund_gate', 'issue_refund');
    expect(on?.label).toBe('Approved');
    expect(on?.ariaLabel).toBe('refund_gate to issue_refund, approved');
    // Only the approval's own edge: other plain edges stay unlabelled.
    expect(edge(graph, 'classify', 'route')?.label).toBeUndefined();
    const last = {
      ...triage,
      nodes: triage.nodes.map((n) => (n.id === 'refund_gate' ? { ...n, next: null } : n)),
    };
    const ended = buildGraph(last).edges.find(
      (e) => e.source === 'refund_gate' && e.className?.includes('graph-edge-end') === true,
    );
    expect(ended?.label).toBe('Approved');
    expect(ended?.ariaLabel).toBe('refund_gate to the end, approved');
  });

  it('REQ-512: each approval has a display-only Rejected stub to a Run stops pill', () => {
    const graph = buildGraph(triage);
    const stops = graph.nodes.filter((n) => n.data.kind === 'stop');
    expect(stops).toHaveLength(1);
    expect(stops[0]?.data).toMatchObject({ label: 'Run stops', after: 'refund_gate' });
    const stub = graph.edges.find((e) => e.target === stops[0]?.id);
    expect(stub).toMatchObject({
      source: 'refund_gate',
      label: 'Rejected',
      ariaLabel: 'refund_gate rejected, the run stops',
    });
    expect(stub?.data).toMatchObject({ back: false, taken: false, stub: true });
    expect(stub?.className).toContain('graph-edge-stub');
    // The stub is never a branch: the card still goes only to the approved step.
    expect(graph.nodes.find((n) => n.id === 'refund_gate')?.data.goesTo).toBe(
      'issue_refund if approved; the run stops if rejected',
    );
    // A step that isn't an approval gets no stub.
    expect(graph.edges.filter((e) => e.data?.stub === true)).toHaveLength(1);
  });

  it('REQ-512: a run never marks the Rejected stub taken, whatever the approval did', () => {
    const steps = [
      stepOf({ step_seq: 1, node_id: 'classify', status: 'succeeded', type: 'ai' }),
      stepOf({
        step_seq: 2,
        node_id: 'route',
        status: 'succeeded',
        type: 'condition',
        output: { result: true },
      }),
      stepOf({ step_seq: 3, node_id: 'refund_gate', status: 'failed', type: 'approval' }),
    ];
    const graph = buildGraph(triage, { steps, selectedStep: null });
    const stub = graph.edges.find((e) => e.data?.stub === true);
    expect(stub?.data?.taken).toBe(false);
    expect(stub?.className).not.toContain('graph-edge-taken');
  });

  it('REQ-512: a repeated approval id gets one stub per card', () => {
    const gate = triage.nodes.find((n) => n.id === 'refund_gate');
    if (gate === undefined) throw new Error('no gate');
    const twice = { ...triage, nodes: [...triage.nodes, gate] };
    const stubs = buildGraph(twice).edges.filter((e) => e.data?.stub === true);
    expect(new Set(stubs.map((e) => e.source)).size).toBe(2);
    expect(new Set(stubs.map((e) => e.target)).size).toBe(2);
  });
});

describe('edge semantics on loops (REQ-512)', () => {
  it('REQ-512: an approval that loops back keeps Approved on its loop label', () => {
    const looped = {
      ...triage,
      nodes: triage.nodes.map((n) => (n.id === 'refund_gate' ? { ...n, next: 'classify' } : n)),
    };
    const graph = buildGraph(looped);
    const back = edge(graph, 'refund_gate', 'classify');
    expect(back?.data?.back).toBe(true);
    expect(back?.label).toBe(
      `Approved: loop, the run stops at ${String(triage.limits.max_steps)} steps`,
    );
    expect(back?.ariaLabel).toBe('refund_gate to classify, approved, loops back');
    expect(graph.edges.filter((e) => e.data?.stub === true)).toHaveLength(1);
  });
});
