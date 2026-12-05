import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CatalogResponse, JsonObject } from '@relay/contract';
import {
  createAjv,
  isNodeType,
  loadCatalog,
  parseDefinition,
  validateDefinition,
  type Catalog,
} from '@relay/engine';
import { deriveCatalog } from '../../../src/lib/catalog-schema.js';
import { CATALOG_UI } from '../../../src/lib/catalog-ui.js';

const readPack = (name: string): Record<string, unknown> =>
  JsonObject.parse(
    JSON.parse(readFileSync(new URL(`../../../../../pack/data/${name}`, import.meta.url), 'utf8')),
  );

const pack = readPack('node_catalog.json');
const catalog: Catalog = loadCatalog(pack);
const derived = deriveCatalog(pack, null, CATALOG_UI);

const PackParam = z.object({
  type: z.string(),
  required: z.boolean(),
  templatable: z.boolean().optional(),
  enum: z.array(z.string()).optional(),
  description: z.string().optional(),
});
type PackParam = z.infer<typeof PackParam>;
const PackEntries = z.array(
  z.object({
    type: z.string(),
    params: z.record(z.string(), PackParam).optional(),
    config: z.record(z.string(), PackParam).optional(),
  }),
);
const Strings = z.array(z.string());
const packNodes = PackEntries.parse(pack['nodes']);
const packTriggers = PackEntries.parse(pack['triggers']);

const asRecord = (v: unknown): Record<string, unknown> => JsonObject.parse(v);

/** Reads a pack param spec back out of a derived schema and its node's templatable list. */
function backToPack(
  schema: Record<string, unknown>,
  templatable: readonly string[],
): Record<string, PackParam> {
  const props = asRecord(schema['properties']);
  const required = Strings.parse(schema['required']);
  return Object.fromEntries(
    Object.entries(props).map(([name, raw]) => {
      const p = asRecord(raw);
      const spec: PackParam = {
        type: z.string().parse(p['type']),
        required: required.includes(name),
      };
      if (templatable.includes(name)) spec.templatable = true;
      if (p['enum'] !== undefined) spec.enum = Strings.parse(p['enum']);
      if (p['description'] !== undefined) spec.description = z.string().parse(p['description']);
      return [name, spec];
    }),
  );
}

/** The pack spec without `templatable: false`, which means the same as leaving it out. */
const normalise = (params: Record<string, PackParam>): Record<string, PackParam> =>
  Object.fromEntries(
    Object.entries(params).map(([name, p]) => {
      const { templatable, ...rest } = p;
      return [name, templatable === true ? { ...rest, templatable } : rest];
    }),
  );

/** The engine's spec for a pack node type, as publish reads it. */
function specOf(type: string) {
  if (!isNodeType(type)) throw new Error(`${type} is not a pack node type`);
  return catalog.node(type);
}

// invalid_output_schema is left out on purpose: JSON Schema can't say "this compiles under strict
// Ajv", so the REQ leaves that one check to validate and publish.
const PARAM_CODES = new Set(['missing_required_param', 'invalid_param_type', 'invalid_enum_value']);

/** Whether publish's param check accepts `value` as `param` on an otherwise valid node. */
function publishAccepts(nodeType: string, param: string, value: unknown): boolean {
  const spec = specOf(nodeType);
  const params: Record<string, unknown> = {};
  for (const p of spec.params.values()) {
    if (p.name === param || !p.required) continue;
    params[p.name] =
      p.enum !== null
        ? p.enum[0]
        : p.type === 'number'
          ? 1
          : p.type === 'object'
            ? { type: 'object' }
            : 'x';
  }
  if (value !== undefined) params[param] = value;
  const parsed = parseDefinition({
    id: 'wf_grid',
    name: 'grid',
    trigger: { type: 'manual' },
    entry: 'a',
    limits: { max_steps: 5 },
    nodes: [{ id: 'a', type: nodeType, params, next: null }],
  });
  if (!parsed.ok) throw new Error('grid definition does not parse');
  const result = validateDefinition(parsed.definition, catalog);
  if (result.ok) return true;
  return !result.errors.some(
    (e) => PARAM_CODES.has(e.code) && e.path === `nodes.0.params.${param}`,
  );
}

const CANDIDATES: readonly unknown[] = [
  undefined,
  '',
  '   ',
  'x',
  '{{trigger.body.a}}',
  0,
  1.5,
  -1,
  2_592_000,
  2_592_001,
  {},
  { type: 'object' },
  [],
  null,
  true,
];

describe('catalog derived for the builder', () => {
  it('REQ-311: the derived params schema round-trips every pack param', () => {
    for (const n of packNodes) {
      const node = derived.nodes.find((d) => d.type === n.type);
      expect(node, n.type).toBeDefined();
      if (node === undefined) continue;
      expect(backToPack(node.params_schema, node.templatable)).toEqual(normalise(n.params ?? {}));
    }
    for (const t of packTriggers) {
      const trigger = derived.triggers.find((d) => d.type === t.type);
      expect(trigger, t.type).toBeDefined();
      if (trigger === undefined) continue;
      expect(backToPack(trigger.config_schema, [])).toEqual(
        normalise(Object.fromEntries(Object.entries(t.config ?? {}))),
      );
    }
    expect(derived.nodes.map((n) => n.type)).toEqual(packNodes.map((n) => n.type));
    expect(derived.triggers.map((t) => t.type)).toEqual(packTriggers.map((t) => t.type));
  });

  it('REQ-311: Ajv on the params schema accepts exactly the values publish accepts', () => {
    const ajv = createAjv();
    let compared = 0;
    for (const node of derived.nodes) {
      const props = asRecord(node.params_schema['properties']);
      const required = Strings.parse(node.params_schema['required']);
      for (const param of Object.keys(props)) {
        const check = ajv.compile(asRecord(props[param]));
        const values = Strings.optional().parse(asRecord(props[param])['enum']) ?? [];
        for (const value of [...CANDIDATES, ...values]) {
          const schemaSays = value === undefined ? !required.includes(param) : check(value);
          expect(schemaSays, `${node.type}.${param} = ${JSON.stringify(value)}`).toBe(
            publishAccepts(node.type, param, value),
          );
          compared += 1;
        }
      }
      // An unknown param is refused by both.
      const whole = ajv.compile(node.params_schema);
      expect(whole({ ...minimalParams(node.type), zzz: 1 })).toBe(false);
      expect(whole(minimalParams(node.type)), node.type).toBe(true);
    }
    expect(compared).toBeGreaterThan(200);
  });

  it('REQ-311: every seed validates against the derived schemas', () => {
    const ajv = createAjv();
    const seeds = z.array(JsonObject).parse(readPack('seed_workflows.json')['workflows']);
    expect(seeds.length).toBeGreaterThan(0);
    for (const seed of seeds) {
      const trigger = asRecord(seed['trigger']);
      const tEntry = derived.triggers.find((t) => t.type === trigger['type']);
      if (tEntry === undefined) throw new Error(`no trigger ${String(trigger['type'])}`);
      const config = Object.fromEntries(Object.entries(trigger).filter(([k]) => k !== 'type'));
      expect(ajv.validate(tEntry.config_schema, config), String(seed['id'])).toBe(true);
      for (const raw of z.array(z.unknown()).parse(seed['nodes'])) {
        const node = asRecord(raw);
        const entry = derived.nodes.find((n) => n.type === node['type']);
        if (entry === undefined) throw new Error(`no node ${String(node['type'])}`);
        const ok = ajv.validate(entry.params_schema, node['params'] ?? {});
        expect(ok, `${String(seed['id'])}.${String(node['id'])}: ${ajv.errorsText()}`).toBe(true);
      }
    }
  });

  it('REQ-311: every derived schema compiles under strict Ajv, and outputs are typed', () => {
    const ajv = createAjv();
    for (const n of derived.nodes) {
      expect(() => ajv.compile(n.params_schema)).not.toThrow();
      if (n.output_schema !== null) expect(() => ajv.compile(n.output_schema ?? {})).not.toThrow();
    }
    for (const t of derived.triggers) expect(() => ajv.compile(t.config_schema)).not.toThrow();

    const out = (type: string) => derived.nodes.find((n) => n.type === type);
    expect(out('ai')).toMatchObject({ output_schema: null, output_schema_param: 'output_schema' });
    expect(out('http_request')?.output_schema).toEqual({
      type: 'object',
      properties: { status: { type: 'number' }, body: { type: ['object', 'string'] } },
    });
    expect(out('delay')?.output_schema).toEqual({ type: 'object', properties: {} });
    // Every field the pack describes maps to a JSON type, so the picker never shows "any".
    for (const n of derived.nodes) {
      const props = n.output_schema === null ? {} : asRecord(n.output_schema['properties']);
      for (const [field, s] of Object.entries(props)) {
        expect(asRecord(s)['type'], `${n.type}.${field}`).toBeDefined();
      }
    }
  });

  it('REQ-311: extension entries follow the pack, and the version covers files and overlay', () => {
    const extension = {
      triggers: [{ type: 'inbox', description: 'Mail arrives', config: {} }],
      nodes: [
        {
          type: 'slack_post',
          side_effect: true,
          requires_approval: false,
          params: { text: { type: 'string', required: true, templatable: true } },
        },
      ],
    };
    const both = deriveCatalog(pack, extension, CATALOG_UI);
    expect(both.nodes.map((n) => [n.type, n.source]).slice(-2)).toEqual([
      ['order_action', 'pack'],
      ['slack_post', 'extension'],
    ]);
    const slack = both.nodes.at(-1);
    expect(slack).toMatchObject({
      ui: null,
      description: null,
      templatable: ['text'],
      output_schema: null,
      output_schema_param: null,
    });
    expect(both.triggers.at(-1)).toMatchObject({ type: 'inbox', source: 'extension', ui: null });

    expect(derived.version).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(deriveCatalog(pack, null, CATALOG_UI).version).toBe(derived.version);
    expect(both.version).not.toBe(derived.version);
    const delay = CATALOG_UI.nodes['delay'];
    if (delay === undefined) throw new Error('no delay overlay');
    const renamed = {
      ...CATALOG_UI,
      nodes: { ...CATALOG_UI.nodes, delay: { ...delay, name: 'Pause' } },
    };
    expect(deriveCatalog(pack, null, renamed).version).not.toBe(derived.version);
  });

  it('REQ-311: the response the controller builds passes the contract', () => {
    expect(() => CatalogResponse.parse({ pack, extension: null, ...derived })).not.toThrow();
  });
});

function minimalParams(type: string): Record<string, unknown> {
  const spec = specOf(type);
  const out: Record<string, unknown> = {};
  for (const p of spec.params.values()) {
    if (!p.required) continue;
    out[p.name] =
      p.enum !== null ? p.enum[0] : p.type === 'number' ? 1 : p.type === 'object' ? {} : 'x';
  }
  return out;
}

describe('catalog derivation edge cases', () => {
  it('REQ-311: an extension output it cannot read gives no schema instead of failing start-up', () => {
    const extension = {
      triggers: [{ type: 'delay', config: { seconds: { type: 'number', required: false } } }],
      nodes: [
        {
          type: 'odd_output',
          side_effect: false,
          requires_approval: false,
          params: {},
          output: { status: { type: 'number' } },
          description: 42,
        },
      ],
    };
    const both = deriveCatalog(pack, extension, CATALOG_UI);
    expect(both.nodes.at(-1)).toMatchObject({ output_schema: null, description: null });
    // The 30-day cap is delay.seconds only, never a trigger that happens to share the name.
    const trig = both.triggers.at(-1);
    expect(JsonObject.parse(trig?.config_schema['properties'])['seconds']).toEqual({
      type: 'number',
      minimum: 0,
    });
  });
});
