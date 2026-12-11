import { describe, expect, it } from 'vitest';
import type { CatalogNode, WorkflowDefinition } from '@relay/contract';
import {
  availableSteps,
  dataSources,
  refLabel,
  refState,
  sampleText,
} from '../../../src/builder/data-sources.js';
import { readRef } from '../../../src/builder/template-parts.js';
import { definitionOf, type Row } from '../../support/definitions.js';
import { workflowFor } from '../../support/fixtures.js';

function node(type: string, output: Record<string, unknown> | null, param?: string): CatalogNode {
  return {
    type,
    source: 'pack',
    description: null,
    side_effect: false,
    requires_approval: false,
    branches: [],
    params_schema: { type: 'object', properties: {} },
    templatable: [],
    output_schema: output === null ? null : { type: 'object', properties: output },
    output_schema_param: param ?? null,
    ui: null,
  };
}

const CATALOG: CatalogNode[] = [
  node('ai', null, 'output_schema'),
  node('condition', { result: { type: 'boolean' } }),
  node('approval', { approved: { type: 'boolean' } }),
  node('order_action', { reference_id: { type: 'string', title: 'Refund reference' } }),
  node('notify', { delivered: { type: 'boolean' } }),
];

const TRIAGE = workflowFor('wf_support_triage').definition;

describe('Data picker sources (REQ-319)', () => {
  it('REQ-319: a step reads the steps that run before it, always or on some paths', () => {
    expect(availableSteps(TRIAGE, 'notify_customer')).toEqual([
      { id: 'classify', availability: 'always' },
      { id: 'route', availability: 'always' },
      { id: 'refund_gate', availability: 'always' },
      { id: 'issue_refund', availability: 'always' },
    ]);
    // The first step reads only the trigger.
    expect(availableSteps(TRIAGE, 'classify')).toEqual([]);
    // A step on the other branch never sees the refund steps.
    expect(availableSteps(TRIAGE, 'notify_support').map((s) => s.id)).toEqual([
      'classify',
      'route',
    ]);
  });

  it('REQ-319: a join after a condition reads each branch only on some paths', () => {
    const def = definitionOf([
      ['a', 'condition', 'yes', 'no'],
      ['yes', 'notify', 'join'],
      ['no', 'notify', 'join'],
      ['join', 'notify', null],
    ]);
    expect(availableSteps(def, 'join')).toEqual([
      { id: 'a', availability: 'always' },
      { id: 'yes', availability: 'some_paths' },
      { id: 'no', availability: 'some_paths' },
    ]);
  });

  it('REQ-319: in a loop a step reads what ran earlier in the pass, never what only runs after it', () => {
    const def = definitionOf([
      ['a', 'notify', 'b'],
      ['b', 'notify', 'c'],
      ['c', 'condition', 'a', null],
    ]);
    expect(availableSteps(def, 'b')).toEqual([{ id: 'a', availability: 'always' }]);
    // A step never reads its own output, even when it loops to itself.
    expect(availableSteps(definitionOf([['a', 'notify', 'a']]), 'a')).toEqual([]);
  });

  it('REQ-319: an unreachable step or an unknown id reads only the trigger', () => {
    const def = definitionOf([
      ['a', 'notify', null],
      ['orphan', 'notify', null],
    ]);
    expect(availableSteps(def, 'orphan')).toEqual([]);
    expect(availableSteps(def, 'nope')).toEqual([]);
    expect(availableSteps({ ...def, entry: 'missing' }, 'a')).toEqual([]);
  });

  it('REQ-319: lists friendly field names from the catalog and from an AI step’s own answers', () => {
    const sources = dataSources(TRIAGE, 'notify_customer', {
      catalog: CATALOG,
      names: { classify: 'Classify ticket' },
    });
    expect(sources.map((s) => [s.kind, s.id, s.name, s.availability])).toEqual([
      ['trigger', null, 'Input', 'always'],
      ['node', 'classify', 'Classify ticket', 'always'],
      ['node', 'route', 'route', 'always'],
      ['node', 'refund_gate', 'refund_gate', 'always'],
      ['node', 'issue_refund', 'issue_refund', 'always'],
    ]);
    expect(sources[1]?.fields.map((f) => [f.path, f.label])).toEqual([
      ['nodes.classify.output.category', 'Category'],
      ['nodes.classify.output.priority', 'Priority'],
      ['nodes.classify.output.summary', 'Summary'],
      ['nodes.classify.output', 'Everything'],
    ]);
    expect(sources[4]?.fields[0]).toEqual({
      path: 'nodes.issue_refund.output.reference_id',
      label: 'Refund reference',
    });
  });

  it('REQ-319: input fields come from usage.input_schema, nested ones by path, with sample values', () => {
    const def: WorkflowDefinition = {
      ...TRIAGE,
      usage: {
        when_to_use: 'Tickets.',
        input_schema: {
          type: 'object',
          properties: {
            order_id: { type: 'string' },
            customer: {
              type: 'object',
              properties: { email: { type: 'string', title: 'Email address' } },
            },
            'bad key': { type: 'string' },
          },
        },
      },
    };
    const [input] = dataSources(def, 'classify', {
      catalog: CATALOG,
      samples: {
        trigger: { order_id: 'A-1', customer: { email: 'a@example.com' }, message: 'Hi‮ there' },
      },
    });
    expect(input?.fields).toEqual([
      { path: 'trigger.body.order_id', label: 'Order id', sample: 'A-1' },
      {
        path: 'trigger.body.customer',
        label: 'Customer',
        sample: '{"email":"a@example.com"}',
      },
      {
        path: 'trigger.body.customer.email',
        label: 'Customer › Email address',
        sample: 'a@example.com',
      },
      // A key only the sample has still shows, with its bidi override made a space.
      { path: 'trigger.body.message', label: 'Message', sample: 'Hi there' },
      {
        path: 'trigger.body',
        label: 'Everything',
        sample: '{"order_id":"A-1","customer":{"email":"a@example.com"},"message":"Hi‮ there"}'
          .replace('‮', ' ')
          .slice(0, 59)
          .concat('…'),
      },
    ]);
  });

  it('REQ-319: a sample value is one capped line of text', () => {
    expect(sampleText(undefined)).toBeUndefined();
    expect(sampleText(42)).toBe('42');
    expect(sampleText('a\nb')).toBe('a b');
    expect(sampleText('x'.repeat(100))).toHaveLength(60);
  });

  it('REQ-319: a chip says whether its reference is data, and whether this step can read it', () => {
    const available = availableSteps(TRIAGE, 'notify_support');
    const state = (inner: string) => refState(readRef(inner), TRIAGE, available);
    expect(state('trigger.body.order_id')).toBe('ok');
    expect(state('nodes.classify.output.summary')).toBe('ok');
    expect(state('nodes.issue_refund.output.reference_id')).toBe('never');
    expect(state('nodes.gone.output.x')).toBe('missing_step');
    expect(state('env.SECRET')).toBe('not_data');
    const join = definitionOf([
      ['a', 'condition', 'yes', 'no'],
      ['yes', 'notify', 'join'],
      ['no', 'notify', 'join'],
      ['join', 'notify', null],
    ]);
    expect(refState(readRef('nodes.yes.output.x'), join, availableSteps(join, 'join'))).toBe(
      'some_paths',
    );
  });

  it('REQ-319: a chip’s words use the step name and the picker’s field label when it has one', () => {
    const sources = dataSources(TRIAGE, 'notify_customer', { catalog: CATALOG });
    const names = { issue_refund: 'Refund' };
    expect(refLabel(readRef('nodes.issue_refund.output.reference_id'), { names, sources })).toBe(
      'Refund › Refund reference',
    );
    expect(refLabel(readRef('trigger.body.order_id'))).toBe('Input › Order id');
    expect(refLabel(readRef('trigger.body'))).toBe('Input › Everything');
    expect(refLabel(readRef('nodes.x.output.a.b_c'))).toBe('x › A › B c');
    expect(refLabel(readRef('secrets.x'))).toBe('Not data');
  });

  it('REQ-319: never offers a step id or key it couldn’t write as a clean data path', () => {
    const def = definitionOf([
      ['fetch.order', 'notify', 'ok\u202e'],
      ['ok\u202e', 'notify', 'plain'],
      ['plain', 'notify', 'last'],
      ['last', 'notify', null],
    ]);
    const sources = dataSources({ ...def, entry: 'fetch.order' }, 'last', {
      catalog: CATALOG,
      samples: { trigger: { 'a\u202eb': 1, 'a b': 2, fine: 3 } },
    });
    expect(sources.map((s) => s.id)).toEqual([null, 'plain']);
    expect(sources[0]?.fields.map((f) => f.path)).toEqual(['trigger.body.fine', 'trigger.body']);
  });

  it('REQ-319: a huge sample lists at most 200 fields per source, then Everything', () => {
    const trigger = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`k${String(i)}`, i]));
    const [input] = dataSources(TRIAGE, 'classify', { catalog: CATALOG, samples: { trigger } });
    expect(input?.fields).toHaveLength(201);
    expect(input?.fields.at(-1)?.label).toBe('Everything');
  });

  it('REQ-319: a sample cut short never splits an emoji, and a step id shows cleaned', () => {
    const text = sampleText(`${'x'.repeat(58)}😀tail`);
    expect(text).toBe(`${'x'.repeat(58)}…`);
    expect(refLabel(readRef('nodes.a\u202eb.output.x'))).toBe('a b › X');
  });

  it("REQ-326: a key press in one step of 200 walks no links and rebuilds only that step's fields", () => {
    const rows = Array.from({ length: 200 }, (_, i): Row => [
      `s${String(i + 1)}`,
      'notify',
      i + 1 < 200 ? `s${String(i + 2)}` : null,
    ]);
    const schema = { type: 'object', properties: { label: { type: 'string' } } };
    const base = definitionOf(rows);
    const def = {
      ...base,
      nodes: base.nodes.map((n) => ({ ...n, type: 'ai', params: { output_schema: schema } })),
    };
    const before = dataSources(def, 's200', { catalog: CATALOG });
    const reach = availableSteps(def, 's200');
    const typed = {
      ...def,
      nodes: def.nodes.map((n) =>
        n.id === 's5' ? { ...n, params: { ...n.params, prompt: 'Step s5 t' } } : n,
      ),
    };
    const after = dataSources(typed, 's200', { catalog: CATALOG });
    expect(availableSteps(typed, 's200')).toBe(reach);
    expect(after.find((s) => s.id === 's4')?.fields).toBe(
      before.find((s) => s.id === 's4')?.fields,
    );
    expect(after.find((s) => s.id === 's5')?.fields).not.toBe(
      before.find((s) => s.id === 's5')?.fields,
    );
    expect(after).toEqual(before);
    // A new link is a new graph: s11 is skipped, so s200 can no longer read it.
    const relinked = {
      ...typed,
      nodes: typed.nodes.map((n) => (n.id === 's10' ? { ...n, next: 's12' } : n)),
    };
    const ids = availableSteps(relinked, 's200').map((s) => s.id);
    expect(ids).toHaveLength(198);
    expect(ids).not.toContain('s11');
  });

  it("REQ-326: while the catalog loads, each render's new empty list still reuses the steps' fields", () => {
    const def = definitionOf([
      ['a', 'notify', 'b'],
      ['b', 'notify', null],
    ]);
    const fieldsOfA = (sources: ReturnType<typeof dataSources>) =>
      sources.find((s) => s.id === 'a')?.fields;
    // The editor passes `catalog.data?.nodes ?? []`, a new array on every render until it loads.
    const first = fieldsOfA(dataSources(def, 'b', { catalog: [] }));
    expect(first).toBeDefined();
    expect(fieldsOfA(dataSources(def, 'b', { catalog: [] }))).toBe(first);
    // Once it loads, the fields are read again from the catalog's schema.
    expect(fieldsOfA(dataSources(def, 'b', { catalog: CATALOG }))).not.toBe(first);
  });
});
