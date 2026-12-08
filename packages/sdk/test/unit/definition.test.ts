import { readFileSync } from 'node:fs';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  approval,
  checkDefinition,
  condition,
  createRelayClient,
  defineWorkflow,
  DefinitionError,
  manual,
  notify,
  ref,
  RelayApiError,
  schedule,
  step,
  webhook,
  type RequestBody,
  type Step,
  type WorkflowDefinition,
} from '@relay/sdk';
import {
  expenseApproval,
  runaway,
  slowFulfillment,
  supportTriage,
} from '../../examples/pack-seeds.js';

const seedFile: unknown = JSON.parse(
  readFileSync(new URL('../../../../pack/data/seed_workflows.json', import.meta.url), 'utf8'),
);
const field = (o: unknown, key: string): unknown =>
  typeof o === 'object' && o !== null ? Object.entries(o).find(([k]) => k === key)?.[1] : undefined;
const seed = (id: string): unknown => {
  const all = field(seedFile, 'workflows');
  const list: readonly unknown[] = Array.isArray(all) ? all : [];
  const found = list.find((w) => field(w, 'id') === id);
  if (found === undefined) throw new Error(`no seed ${id}`);
  return found;
};
const secretOf = (id: string): string => {
  const secret = field(field(seed(id), 'trigger'), 'secret');
  if (typeof secret !== 'string') throw new Error(`seed ${id} has no secret`);
  return secret;
};

const say = notify({ channel: 'chat', to: '#ops', message: 'hi' });
const base = {
  id: 'wf_t',
  name: 'T',
  trigger: manual(),
  limits: { max_steps: 5 },
} as const;

describe('definition builder (REQ-503)', () => {
  it('REQ-503: rebuilds every pack seed exactly as seed_workflows.json has it', () => {
    expect(supportTriage(secretOf('wf_support_triage'))).toStrictEqual(seed('wf_support_triage'));
    expect(expenseApproval(secretOf('wf_expense_approval'))).toStrictEqual(
      seed('wf_expense_approval'),
    );
    expect(slowFulfillment()).toStrictEqual(seed('wf_slow_fulfillment'));
    expect(runaway()).toStrictEqual(seed('wf_runaway'));
  });

  it('REQ-503: keeps node order, ends a node with no edge, and returns the body POST /workflows takes', () => {
    const def = defineWorkflow({
      ...base,
      entry: 'b',
      nodes: { b: say, a: say },
      edges: { b: 'a' },
    });
    expect(def.nodes.map((n) => [n.id, n.next])).toEqual([
      ['b', 'a'],
      ['a', null],
    ]);
    expectTypeOf(def).toEqualTypeOf<WorkflowDefinition>();
    expectTypeOf<WorkflowDefinition>().toEqualTypeOf<RequestBody<'/workflows', 'post'>>();
  });

  it('REQ-503: copies params, so changing the input later leaves the built definition alone', () => {
    const params = { channel: 'chat' as const, to: '#ops', message: 'before' };
    const def = defineWorkflow({ ...base, entry: 'a', nodes: { a: notify(params) }, edges: {} });
    params.message = 'after';
    expect(def.nodes[0]?.params).toMatchObject({ message: 'before' });
  });

  it('REQ-503: unknown ids, a condition without both branches and branches on a plain node do not compile', () => {
    const check = condition({ left: ref('trigger.body.x'), op: 'equals', right: '1' });
    // Never called: these lines are checked by the compiler (tsc -b), not run.
    const compileOnly = (): void => {
      defineWorkflow({
        ...base,
        // @ts-expect-error entry must be a node id
        entry: 'missing',
        nodes: { a: say },
        edges: {},
      });
      // @ts-expect-error a condition needs its on_true/on_false entry
      defineWorkflow({ ...base, entry: 'c', nodes: { c: check, a: say }, edges: {} });
      defineWorkflow({
        ...base,
        entry: 'a',
        nodes: { a: say },
        // @ts-expect-error next must name a node
        edges: { a: 'nowhere' },
      });
      defineWorkflow({
        ...base,
        entry: 'a',
        nodes: { a: say, b: say },
        // @ts-expect-error only a condition has branches
        edges: { a: { on_true: 'b', on_false: null } },
      });
      // @ts-expect-error a condition is built with condition()
      step('condition', {});
      // @ts-expect-error the catalog's enum for notify.channel
      notify({ channel: 'sms', to: 'x', message: 'y' });
    };
    expect(compileOnly).toBeTypeOf('function');
  });

  it('REQ-503: the same mistakes from untyped code throw DefinitionError naming the node', () => {
    const loose =
      (nodes: Record<string, unknown>, edges: Record<string, unknown>, entry = 'a') =>
      (): void => {
        // Untyped input, as JavaScript would send it.
        Reflect.apply(defineWorkflow, undefined, [
          JSON.parse(JSON.stringify({ ...base, entry, nodes, edges })),
        ]);
      };
    const check = condition({ left: '1', op: 'equals', right: '1' });
    expect(loose({ a: say }, {}, 'zz')).toThrow(new DefinitionError('entry "zz" is not a node'));
    expect(loose({ a: say }, { a: 'zz' })).toThrow(
      'node "a": next names "zz", which is not a node',
    );
    expect(loose({ a: say }, { b: 'a' })).toThrow('edges name "b", which is not a node');
    expect(loose({ a: check }, { a: { on_true: null } })).toThrow(
      'node "a": a condition needs edges with on_true and on_false',
    );
    expect(loose({ a: say }, { a: { on_true: 'a', on_false: 'a' } })).toThrow(
      'node "a": only a condition has on_true and on_false',
    );
    expect(loose({ a: { type: 'condition', params: {}, branches: false } }, {})).toThrow(
      'node "a": build a condition with condition()',
    );
  });

  it("REQ-503: ids named like Object.prototype members work, and ids that can't keep their order are refused", () => {
    const def = defineWorkflow({
      ...base,
      entry: 'constructor',
      nodes: { constructor: say, toString: say },
      edges: { constructor: 'toString', toString: null },
    });
    expect(def.nodes.map((n) => [n.id, n.next])).toEqual([
      ['constructor', 'toString'],
      ['toString', null],
    ]);
    expect(() =>
      defineWorkflow({ ...base, entry: 'b', nodes: { b: say, 2: say }, edges: {} }),
    ).toThrow(
      new DefinitionError(
        `node id "2" can't keep its order: use an id that isn't empty or a whole number`,
      ),
    );
    expect(() =>
      defineWorkflow({ ...base, entry: 'a', nodes: { a: say, '': say }, edges: {} }),
    ).toThrow(DefinitionError);
    // An edge left out is read as the node's own, never as Object.prototype.toString.
    expect((): void => {
      Reflect.apply(defineWorkflow, undefined, [
        { ...base, entry: 'a', nodes: { a: say, toString: say }, edges: { a: null } },
      ]);
    }).not.toThrow();
    const hidden: Record<string, Step> = { a: say };
    Object.setPrototypeOf(hidden, { b: say });
    expect(() => defineWorkflow({ ...base, entry: 'a', nodes: hidden, edges: {} })).toThrow(
      'nodes must be a plain object keyed by node id',
    );
  });

  it('REQ-503: params that are not plain JSON values are refused with DefinitionError', () => {
    const fn = step('x', { f: () => 1 });
    expect(() => defineWorkflow({ ...base, entry: 'a', nodes: { a: fn }, edges: {} })).toThrow(
      'node "a": params must be plain JSON values',
    );
  });

  it('REQ-503: a condition branch may be null, and edges may loop back', () => {
    const def = defineWorkflow({
      ...base,
      entry: 'c',
      nodes: {
        c: condition({ left: ref('trigger.body.n'), op: 'less_than', right: '3' }),
        a: say,
      },
      edges: { c: { on_true: 'a', on_false: null }, a: 'c' },
    });
    expect(def.nodes).toEqual([
      expect.objectContaining({ id: 'c', on_true: 'a', on_false: null }),
      expect.objectContaining({ id: 'a', next: 'c' }),
    ]);
    expect(def.nodes[0]).not.toHaveProperty('next');
  });

  it('REQ-503: ref writes a template path and refuses expressions and other roots', () => {
    expect(ref('trigger.body.order_id')).toBe('{{trigger.body.order_id}}');
    expect(ref('nodes.lookup.output')).toBe('{{nodes.lookup.output}}');
    expectTypeOf(ref('trigger.body.a')).toEqualTypeOf<'{{trigger.body.a}}'>();
    // @ts-expect-error only trigger.body and nodes.<id>.output are roots
    expect(() => ref('env.SECRET')).toThrow(DefinitionError);
    expect(() => ref('trigger.body.a + 1')).toThrow(DefinitionError);
    expect(() => ref('trigger.body.a}}{{x')).toThrow(DefinitionError);
    expect(() => ref('nodes..output')).toThrow(DefinitionError);
  });

  it('REQ-503: triggers, extension steps and workflow extras pass through as written', () => {
    const def = defineWorkflow({
      ...base,
      trigger: schedule({ cron: '*/5 * * * *', timezone: 'Europe/Berlin' }),
      entry: 'wait',
      nodes: { wait: step('wait_event', { event: 'paid' }), gate: approval({ message: 'ok?' }) },
      edges: { wait: 'gate' },
      redaction: { patterns: ['email'] },
    });
    expect(def.trigger).toEqual({
      type: 'schedule',
      cron: '*/5 * * * *',
      timezone: 'Europe/Berlin',
    });
    expect(def.nodes[0]).toEqual({
      id: 'wait',
      type: 'wait_event',
      params: { event: 'paid' },
      next: 'gate',
    });
    expect(def.redaction).toEqual({ patterns: ['email'] });
    expect(webhook({ secret: 's', dedupe: true })).toEqual({
      type: 'webhook',
      secret: 's',
      dedupe: true,
    });
  });

  it('REQ-503: checkDefinition posts to /workflows/validate and returns its answer', async () => {
    const sent: Request[] = [];
    const answer = { valid: false, errors: [{ code: 'invalid_node_type' }], warnings: [] };
    const client = createRelayClient({
      baseUrl: 'http://relay.test',
      token: 'tok',
      fetch: (request) => {
        sent.push(request);
        return Promise.resolve(Response.json(answer));
      },
    });
    const def = defineWorkflow({ ...base, entry: 'a', nodes: { a: say }, edges: {} });
    await expect(checkDefinition(client, def)).resolves.toEqual(answer);
    expect(sent.map((r) => [r.method, r.url])).toEqual([
      ['POST', 'http://relay.test/workflows/validate'],
    ]);
    expect(await sent[0]?.json()).toEqual(def);

    const failing = createRelayClient({
      baseUrl: 'http://relay.test',
      fetch: () =>
        Promise.resolve(Response.json({ error: { code: 'unauthorized' } }, { status: 401 })),
    });
    await expect(checkDefinition(failing, def)).rejects.toEqual(
      new RelayApiError(401, { error: { code: 'unauthorized' } }),
    );
  });
});
