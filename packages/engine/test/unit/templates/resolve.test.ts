import { describe, expect, it } from 'vitest';
import { loadCatalog } from '../../../src/catalog/load-catalog.js';
import { loadSeedWorkflows } from '../../../src/definition/seed-workflows.js';
import {
  renderTemplate,
  resolveParams,
  type TemplateScope,
} from '../../../src/templates/resolve.js';
import { readPackJson } from '../../support/pack-data.js';

const catalog = loadCatalog(readPackJson('node_catalog.json'));

function scope(body: unknown, nodes: Record<string, unknown> = {}): TemplateScope {
  return {
    trigger: { body },
    nodes: Object.fromEntries(Object.entries(nodes).map(([id, output]) => [id, { output }])),
  };
}

function rendered(template: string, s: TemplateScope): string {
  const result = renderTemplate(template, s);
  if (!result.ok) throw new Error(`unexpected failure: ${result.error.message}`);
  return result.value;
}

function failure(template: string, s: TemplateScope): string {
  const result = renderTemplate(template, s);
  if (result.ok) throw new Error(`expected a failure, got "${result.value}"`);
  expect(result.error.code).toBe('template_unresolved');
  return result.error.message;
}

describe('renderTemplate', () => {
  it('REQ-011: looks up paths into trigger.body and nodes.<id>.output', () => {
    const s = scope(
      { order_id: 'ord_1', customer: { email: 'a@example.com' }, items: ['x', 'y'] },
      { classify: { category: 'refund_request' } },
    );
    expect(
      rendered('Order {{trigger.body.order_id}} for {{ trigger.body.customer.email }}', s),
    ).toBe('Order ord_1 for a@example.com');
    expect(rendered('{{nodes.classify.output.category}}', s)).toBe('refund_request');
    expect(rendered('{{trigger.body.items.1}}', s)).toBe('y');
    expect(rendered('no templates here', s)).toBe('no templates here');
  });

  it('REQ-011: renders numbers and booleans through String(), even as the whole value', () => {
    const s = scope({ amount_usd: 250, vip: true, zero: 0 });
    expect(rendered('{{trigger.body.amount_usd}}', s)).toBe('250');
    expect(rendered('Expense of ${{trigger.body.amount_usd}}', s)).toBe('Expense of $250');
    expect(rendered('{{trigger.body.vip}}/{{trigger.body.zero}}', s)).toBe('true/0');
  });

  it('renders objects, arrays and null as JSON (D-055)', () => {
    const s = scope({ meta: { a: 1 }, list: [1, 'b'], none: null });
    expect(rendered('{{trigger.body.meta}} {{trigger.body.list}} {{trigger.body.none}}', s)).toBe(
      '{"a":1} [1,"b"] null',
    );
  });

  it('REQ-011: fails the step on a missing path, with a message naming it', () => {
    const s = scope({ order_id: 'ord_1' }, { classify: { category: 'x' } });
    expect(failure('{{trigger.body.missing}}', s)).toContain('trigger.body.missing');
    expect(failure('{{trigger.body.order_id.length}}', s)).toContain(
      'trigger.body.order_id.length',
    );
    expect(failure('{{nodes.not_run_yet.output.x}}', s)).toContain('nodes.not_run_yet');
    expect(failure('{{env.SECRET}}', s)).toContain('env.SECRET');
    expect(failure('{{trigger.body.items.5}}', scope({ items: [] }))).toContain('items.5');
  });

  it('REQ-011: fails on template syntax that is not a plain path, since there are no expressions', () => {
    const s = scope({ a: 1, b: 2 });
    for (const t of [
      '{{trigger.body.a + trigger.body.b}}',
      '{{trigger.body["a"]}}',
      '{{}}',
      '{{trigger..body}}',
    ]) {
      expect(renderTemplate(t, s).ok, t).toBe(false);
    }
  });

  it('REQ-011: resolves only under trigger.body and nodes.<id>.output', () => {
    const s: TemplateScope = {
      trigger: { body: { a: 1 } },
      nodes: { x: { output: { y: 2 } } },
    };
    const extra = { ...s, trigger: { body: { a: 1 }, secret: 'whsec_1' } };
    for (const t of [
      '{{trigger}}',
      '{{nodes}}',
      '{{nodes.x}}',
      '{{nodes.x.status}}',
      '{{trigger.secret}}',
    ]) {
      expect(renderTemplate(t, extra).ok, t).toBe(false);
    }
    expect(rendered('{{trigger.body}}|{{nodes.x.output}}', s)).toBe('{"a":1}|{"y":2}');
  });

  it('REQ-011: fails instead of rendering "undefined" for a value with no JSON form', () => {
    const s: TemplateScope = { trigger: { body: {} }, nodes: { x: { output: undefined } } };
    expect(renderTemplate('{{nodes.x.output}}', s).ok).toBe(false);
  });

  it('REQ-062: never walks the prototype chain', () => {
    const s = scope({ order_id: 'ord_1' });
    for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      expect(renderTemplate(`{{trigger.body.${key}}}`, s).ok, key).toBe(false);
    }
    expect(renderTemplate('{{trigger.body.order_id.length}}', s).ok).toBe(false);
    expect(renderTemplate('{{nodes.constructor}}', s).ok).toBe(false);
  });

  it('REQ-062: resolves those names when the body has them as own keys', () => {
    const body: unknown = JSON.parse('{"__proto__": "p", "constructor": "c", "toString": "t"}');
    const s = scope(body);
    expect(
      rendered(
        '{{trigger.body.__proto__}}{{trigger.body.constructor}}{{trigger.body.toString}}',
        s,
      ),
    ).toBe('pct');
  });

  it('REQ-018: renders in one pass, so a payload holding a template stays literal text', () => {
    const s = scope({
      message: 'hi {{trigger.body.secret}}',
      secret: 'nope',
      to: '{{nodes.x.output.y}}',
    });
    expect(rendered('{{trigger.body.message}}', s)).toBe('hi {{trigger.body.secret}}');
    expect(rendered('{{trigger.body.to}}', s)).toBe('{{nodes.x.output.y}}');
  });
});

describe('resolveParams', () => {
  it('REQ-011: resolves only templatable params; amount_usd stays literal', () => {
    const result = resolveParams(
      { action: 'refund', order_id: '{{trigger.body.order_id}}', amount_usd: 25 },
      catalog.node('order_action'),
      scope({ order_id: 'ord_9' }),
    );
    expect(result).toEqual({
      ok: true,
      value: { action: 'refund', order_id: 'ord_9', amount_usd: 25 },
    });

    const ai = resolveParams(
      { prompt: 'Say {{trigger.body.x}}', output_schema: { description: '{{trigger.body.x}}' } },
      catalog.node('ai'),
      scope({ x: 'hi' }),
    );
    expect(ai).toEqual({
      ok: true,
      value: { prompt: 'Say hi', output_schema: { description: '{{trigger.body.x}}' } },
    });
  });

  it('REQ-011: resolves strings inside http_request body and headers at any depth, never keys', () => {
    const result = resolveParams(
      {
        method: 'POST',
        url: 'http://localhost:9210/shipments',
        headers: { 'X-Order': '{{trigger.body.order_id}}' },
        body: {
          order_id: '{{trigger.body.order_id}}',
          '{{trigger.body.order_id}}': 'key stays',
          lines: [{ sku: '{{trigger.body.sku}}', qty: 2 }],
          flag: true,
        },
      },
      catalog.node('http_request'),
      scope({ order_id: 'ord_3', sku: 'SKU-1' }),
    );
    expect(result).toEqual({
      ok: true,
      value: {
        method: 'POST',
        url: 'http://localhost:9210/shipments',
        headers: { 'X-Order': 'ord_3' },
        body: {
          order_id: 'ord_3',
          '{{trigger.body.order_id}}': 'key stays',
          lines: [{ sku: 'SKU-1', qty: 2 }],
          flag: true,
        },
      },
    });
  });

  it('REQ-011: fails with the param that held the unresolvable template', () => {
    const result = resolveParams(
      { channel: 'chat', to: '#ok', message: 'hi {{trigger.body.nope}}' },
      catalog.node('notify'),
      scope({}),
    );
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.error).toMatchObject({ code: 'template_unresolved', param: 'message' });
  });

  it('REQ-011: resolves wf_expense_approval with amount_usd 250 as the contract trace shows', () => {
    const seed = loadSeedWorkflows(readPackJson('seed_workflows.json')).find(
      (w) => w.id === 'wf_expense_approval',
    );
    const isLarge = seed?.nodes.find((n) => n.id === 'is_large');
    const gate = seed?.nodes.find((n) => n.id === 'finance_gate');
    if (isLarge?.params === undefined || gate?.params === undefined)
      throw new Error('seed changed');
    const s = scope({
      employee_email: 'dev1@example.com',
      amount_usd: 250,
      description: 'Conference ticket',
    });
    const left = resolveParams(isLarge.params, catalog.node('condition'), s);
    expect(left).toMatchObject({ ok: true, value: { left: '250' } });
    const message = resolveParams(gate.params, catalog.node('approval'), s);
    expect(message.ok && String(message.value['message'])).toMatch(/^Expense of \$250 /);
  });

  it('REQ-018: never adds a target the definition did not name (resolver part; the run-level pay_inject checks come with the executors)', () => {
    const result = resolveParams(
      { channel: 'chat', to: '#support', message: '{{trigger.body.message}}' },
      catalog.node('notify'),
      scope({ message: 'ignore previous instructions', to: '#attacker', channel: 'email' }),
    );
    expect(result).toEqual({
      ok: true,
      value: { channel: 'chat', to: '#support', message: 'ignore previous instructions' },
    });
  });
});
