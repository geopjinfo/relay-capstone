import { describe, expect, it } from 'vitest';
import { loadCatalog } from '../../../src/catalog/load-catalog.js';
import { isNodeType, isTriggerType, NODE_TYPES } from '../../../src/catalog/catalog.js';
import { DomainError } from '../../../src/errors.js';
import { asArray, readPackJson } from '../../support/pack-data.js';

function packCatalog(): Record<string, unknown> {
  const raw = readPackJson('node_catalog.json');
  if (typeof raw !== 'object' || raw === null) throw new Error('catalog is not an object');
  return { ...raw };
}

function expectCatalogInvalid(raw: unknown, message: RegExp): void {
  let caught: unknown;
  try {
    loadCatalog(raw);
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(DomainError);
  expect(caught).toMatchObject({ code: 'catalog_invalid' });
  expect(String(caught)).toMatch(message);
}

describe('loadCatalog', () => {
  it('REQ-001: loads the provided node catalog with every node and trigger type', () => {
    const catalog = loadCatalog(readPackJson('node_catalog.json'));
    expect([...catalog.nodeTypes].sort()).toEqual([...NODE_TYPES].sort());
    expect([...catalog.triggerTypes].sort()).toEqual(['manual', 'schedule', 'webhook']);
  });

  it('REQ-001: exposes side_effect and requires_approval as the file states them', () => {
    const catalog = loadCatalog(readPackJson('node_catalog.json'));
    const flags = Object.fromEntries(
      catalog.nodeTypes.map((t) => [
        t,
        [catalog.node(t).sideEffect, catalog.node(t).requiresApproval],
      ]),
    );
    expect(flags).toEqual({
      http_request: [true, false],
      condition: [false, false],
      delay: [false, false],
      notify: [true, false],
      ai: [false, false],
      approval: [false, false],
      order_action: [true, true],
    });
  });

  it('REQ-001: exposes required, templatable and enum params per node type', () => {
    const catalog = loadCatalog(readPackJson('node_catalog.json'));
    const notify = catalog.node('notify');
    expect(notify.requiredParams).toEqual(['channel', 'to', 'message']);
    expect(notify.templatableParams).toEqual(['to', 'subject', 'message']);
    expect(notify.params.get('channel')).toEqual({
      name: 'channel',
      type: 'string',
      required: true,
      templatable: false,
      enum: ['email', 'chat'],
    });
    expect(notify.params.get('subject')).toMatchObject({
      required: false,
      templatable: true,
      enum: null,
    });

    const order = catalog.node('order_action');
    expect(order.templatableParams).toEqual(['order_id']);
    expect(order.params.get('amount_usd')).toMatchObject({ type: 'number', templatable: false });

    expect(catalog.node('ai').params.get('output_schema')).toMatchObject({
      type: 'object',
      templatable: false,
    });
    expect(catalog.node('condition').branches).toEqual(['on_true', 'on_false']);
    expect(catalog.node('notify').branches).toEqual([]);
  });

  it('REQ-001: exposes trigger config, with the webhook secret required', () => {
    const catalog = loadCatalog(readPackJson('node_catalog.json'));
    expect(catalog.trigger('webhook').requiredConfig).toEqual(['secret']);
    expect(catalog.trigger('schedule').requiredConfig).toEqual(['cron']);
    expect(catalog.trigger('manual').requiredConfig).toEqual([]);
  });

  it('returns lookups the caller cannot change', () => {
    const catalog = loadCatalog(readPackJson('node_catalog.json'));
    expect(Object.isFrozen(catalog.node('notify').requiredParams)).toBe(true);
    expect(Object.isFrozen(catalog.node('notify'))).toBe(true);
    expect(Object.isFrozen(catalog.nodeTypes)).toBe(true);
  });

  it('rejects input that is not a catalog', () => {
    expectCatalogInvalid(null, /node catalog/);
    expectCatalogInvalid({ triggers: [], nodes: 'x' }, /nodes/);
  });

  it('rejects a catalog that is missing a node type the engine runs', () => {
    const raw = packCatalog();
    const nodes = asArray(raw['nodes']);
    raw['nodes'] = nodes.slice(1);
    expectCatalogInvalid(raw, /missing node type http_request/);
  });

  it('rejects a node type the engine has no executor for', () => {
    const raw = packCatalog();
    const nodes = asArray(raw['nodes']);
    raw['nodes'] = [
      ...nodes,
      { type: 'teleport', side_effect: false, requires_approval: false, params: {} },
    ];
    expectCatalogInvalid(raw, /unknown node type teleport/);
  });

  it('rejects a node type listed twice', () => {
    const raw = packCatalog();
    const nodes = asArray(raw['nodes']);
    raw['nodes'] = [...nodes, nodes[0]];
    expectCatalogInvalid(raw, /duplicate node type http_request/);
  });

  it('rejects an unknown or missing trigger type', () => {
    const raw = packCatalog();
    raw['triggers'] = [
      { type: 'manual', config: {} },
      { type: 'email', config: {} },
    ];
    expectCatalogInvalid(raw, /unknown trigger type email/);
    raw['triggers'] = [{ type: 'manual', config: {} }];
    expectCatalogInvalid(raw, /missing trigger type webhook, schedule/);
  });

  it('rejects an enum on a param that is not a string', () => {
    const raw = packCatalog();
    raw['nodes'] = [
      {
        type: 'delay',
        side_effect: false,
        requires_approval: false,
        params: { seconds: { type: 'number', required: true, enum: ['1'] } },
      },
    ];
    expectCatalogInvalid(raw, /enum/);
  });
});

describe('isNodeType / isTriggerType', () => {
  it('REQ-238: on_failure is an engine trigger outside the pack catalog', () => {
    const catalog = loadCatalog(readPackJson('node_catalog.json'));
    expect(isTriggerType('on_failure')).toBe(true);
    expect(catalog.triggerTypes).not.toContain('on_failure');
  });

  it('accept only the fixed catalog types', () => {
    expect(isNodeType('order_action')).toBe(true);
    expect(isNodeType('teleport')).toBe(false);
    expect(isNodeType('__proto__')).toBe(false);
    expect(isTriggerType('webhook')).toBe(true);
    expect(isTriggerType('cron')).toBe(false);
  });
});
