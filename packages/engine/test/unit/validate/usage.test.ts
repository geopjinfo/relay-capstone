import { describe, expect, it } from 'vitest';
import { loadCatalog } from '../../../src/catalog/load-catalog.js';
import { parseDefinition, type WorkflowDefinition } from '../../../src/definition/definition.js';
import {
  validateDefinition,
  type ValidateOptions,
} from '../../../src/validate/validate-definition.js';
import {
  compileInputSchema,
  INPUT_SCHEMA_FORMATS,
  INPUT_SCHEMA_LIMITS,
  INPUT_SCHEMA_MAX_BYTES,
  jsonBytesUpTo,
  jsonDepthWithin,
  USAGE_EXAMPLE_MAX_BYTES,
  USAGE_JSON_MAX_DEPTH,
} from '../../../src/schema/json-schema.js';
import { readPackJson } from '../../support/pack-data.js';

const catalog = loadCatalog(readPackJson('node_catalog.json'));
const on: ValidateOptions = { workflowUsage: true };

const inputSchema = {
  type: 'object',
  properties: { text: { type: 'string' }, order_id: { type: 'string', minLength: 5 } },
  additionalProperties: false,
};

function parse(usage: unknown): ReturnType<typeof parseDefinition> {
  return parseDefinition({
    id: 'wf_usage',
    name: 'Usage',
    ...(usage === undefined ? {} : { usage }),
    trigger: { type: 'manual' },
    entry: 'n1',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'n1',
        type: 'notify',
        params: { channel: 'chat', to: '#x', message: 'hi' },
        next: null,
      },
    ],
  });
}

function withUsage(usage: unknown): WorkflowDefinition {
  const res = parse(usage);
  if (!res.ok) throw new Error(`fixture does not parse: ${JSON.stringify(res.issues)}`);
  return res.definition;
}

function errors(
  def: WorkflowDefinition,
  options: ValidateOptions = on,
): { code: string; path: string }[] {
  const res = validateDefinition(def, catalog, options);
  return res.ok ? [] : res.errors.map(({ code, path }) => ({ code, path }));
}

describe('workflow usage block (REQ-620)', () => {
  it('REQ-620: a full usage block parses and publishes with the flag on', () => {
    const def = withUsage({
      when_to_use: 'A customer chat message that needs an answer or an order lookup.',
      input_schema: inputSchema,
      examples: [
        { name: 'question', input: { text: 'where is my parcel?' } },
        { name: 'order', input: { order_id: 'ord_1' } },
      ],
      returns: 'A reply posted back to the chat.',
    });
    expect(errors(def)).toEqual([]);
  });

  it('REQ-620: a definition without usage is unchanged in either flag state', () => {
    const res = parse(undefined);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect('usage' in res.definition).toBe(false);
    expect(errors(res.definition, {})).toEqual([]);
  });

  it('REQ-620: publish refuses usage while RELAY_WORKFLOW_USAGE is off, as under graded', () => {
    const def = withUsage({ when_to_use: 'Any time.' });
    expect(errors(def, {})).toEqual([{ code: 'invalid_usage', path: 'usage' }]);
    expect(errors(def, { workflowUsage: false })).toEqual([
      { code: 'invalid_usage', path: 'usage' },
    ]);
  });

  it('REQ-620: the shape is strict: unknown keys, an empty when_to_use and more than 10 examples are parse errors', () => {
    expect(parse({ when_to_use: 'x', extra: 1 }).ok).toBe(false);
    expect(parse({ when_to_use: '' }).ok).toBe(false);
    expect(parse({ input_schema: inputSchema }).ok).toBe(false);
    const many = Array.from({ length: 11 }, (_, i) => ({ name: `e${String(i)}`, input: {} }));
    expect(parse({ when_to_use: 'x', input_schema: { type: 'object' }, examples: many }).ok).toBe(
      false,
    );
    expect(parse({ when_to_use: 'x', input_schema: [] }).ok).toBe(false);
  });

  it('REQ-620: input_schema must compile and have an object root', () => {
    expect(errors(withUsage({ when_to_use: 'x', input_schema: { type: 'string' } }))).toEqual([
      { code: 'invalid_input_schema', path: 'usage.input_schema' },
    ]);
    expect(errors(withUsage({ when_to_use: 'x', input_schema: {} }))).toEqual([
      { code: 'invalid_input_schema', path: 'usage.input_schema' },
    ]);
    // strictSchema: a typo'd keyword is refused rather than silently ignored.
    expect(
      errors(withUsage({ when_to_use: 'x', input_schema: { type: 'object', requried: ['text'] } })),
    ).toEqual([{ code: 'invalid_input_schema', path: 'usage.input_schema' }]);
  });

  it('REQ-620: each example that does not match input_schema is its own error, with the field named', () => {
    const res = validateDefinition(
      withUsage({
        when_to_use: 'x',
        input_schema: { ...inputSchema, required: ['text'] },
        examples: [
          { name: 'good', input: { text: 'hi' } },
          { name: 'missing', input: {} },
          { name: 'bad order', input: { text: 'hi', order_id: 'x1' } },
        ],
      }),
      catalog,
      on,
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errors.map(({ code, path }) => ({ code, path }))).toEqual([
      { code: 'invalid_usage', path: 'usage.examples.1.input' },
      { code: 'invalid_usage', path: 'usage.examples.2.input' },
    ]);
    expect(res.errors[0].message).toContain("required property 'text'");
    expect(res.errors[1]?.message).toContain('input.order_id');
  });

  it('REQ-620: examples without an input_schema are refused, since nothing checks them', () => {
    expect(
      errors(withUsage({ when_to_use: 'x', examples: [{ name: 'a', input: { text: 'hi' } }] })),
    ).toEqual([{ code: 'invalid_usage', path: 'usage.examples' }]);
  });

  it('REQ-620: usage errors come first, before trigger and node errors, in definition order', () => {
    const res = parseDefinition({
      id: 'wf_usage',
      name: 'Usage',
      usage: { when_to_use: 'x', input_schema: { type: 'array' } },
      trigger: { type: 'nope' },
      entry: 'n1',
      limits: { max_steps: 5 },
      nodes: [{ id: 'n1', type: 'notify', params: { channel: 'chat', to: '#x', message: 'hi' } }],
    });
    if (!res.ok) throw new Error('fixture does not parse');
    expect(errors(res.definition).map((e) => e.code)).toEqual([
      'invalid_input_schema',
      'invalid_trigger_type',
    ]);
  });

  it('REQ-620: a regular expression anywhere in input_schema is refused, so no request can backtrack the api', () => {
    const refused = (schema: Record<string, unknown>) =>
      errors(withUsage({ when_to_use: 'x', input_schema: schema }));
    expect(
      refused({ type: 'object', properties: { t: { type: 'string', pattern: '^(a+)+$' } } }),
    ).toEqual([{ code: 'invalid_input_schema', path: 'usage.input_schema' }]);
    expect(refused({ type: 'object', patternProperties: { '^x': {} } })).toEqual([
      { code: 'invalid_input_schema', path: 'usage.input_schema' },
    ]);
    expect(
      refused({ type: 'object', anyOf: [{ properties: { a: { items: { pattern: 'x' } } } }] }),
    ).toEqual([{ code: 'invalid_input_schema', path: 'usage.input_schema' }]);
    // Under fields named like keywords: the walk knows each keyword's position, so the name doesn't fool it.
    for (const name of ['properties', '$defs']) {
      expect(
        refused({ type: 'object', properties: { [name]: { type: 'string', pattern: '^(a+)+$' } } }),
        name,
      ).toEqual([{ code: 'invalid_input_schema', path: 'usage.input_schema' }]);
    }
    expect(
      refused({
        type: 'object',
        $defs: { properties: { type: 'string', pattern: '^(a+)+$' } },
        properties: { t: { $ref: '#/$defs/properties' } },
      }),
    ).toEqual([{ code: 'invalid_input_schema', path: 'usage.input_schema' }]);
    expect(refused({ type: 'object', propertyNames: { pattern: '^x' } })).toEqual([
      { code: 'invalid_input_schema', path: 'usage.input_schema' },
    ]);
    // uniqueItems on objects compares every pair: quadratic in an untrusted body.
    expect(
      refused({ type: 'object', properties: { a: { type: 'array', uniqueItems: true } } }),
    ).toEqual([{ code: 'invalid_input_schema', path: 'usage.input_schema' }]);
    // A $schema other than draft 2020-12 is a 422, not an exception.
    expect(refused({ $schema: 'http://json-schema.org/draft-07/schema#', type: 'object' })).toEqual(
      [{ code: 'invalid_input_schema', path: 'usage.input_schema' }],
    );
    // A field called "pattern", or data that holds the word, is no regex.
    expect(refused({ type: 'object', properties: { pattern: { type: 'string' } } })).toEqual([]);
    expect(refused({ type: 'object', properties: { t: { enum: ['pattern'] } } })).toEqual([]);
  });

  it('REQ-620: an example with a misspelled key names that key', () => {
    const res = validateDefinition(
      withUsage({
        when_to_use: 'x',
        input_schema: {
          type: 'object',
          properties: { text: { type: 'string' } },
          additionalProperties: false,
        },
        examples: [{ name: 'typo', input: { txt: 'hi' } }],
      }),
      catalog,
      on,
    );
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errors[0].message).toBe(
      'example "typo" does not match input_schema: input.txt must NOT have additional properties',
    );
  });
  it('REQ-620: every reference keyword is refused, so a schema is a finite tree with bounded cost', () => {
    const refused = (schema: Record<string, unknown>) =>
      errors(withUsage({ when_to_use: 'x', input_schema: schema }));
    const nested = (inner: Record<string, unknown>) => ({
      type: 'object',
      properties: { t: inner },
    });
    // A recursive $ref under anyOf revisits each value once per branch: exponential in depth.
    expect(
      refused({ type: 'object', anyOf: [{ $ref: '#' }, { $ref: '#' }], properties: {} }),
    ).toEqual([{ code: 'invalid_input_schema', path: 'usage.input_schema' }]);
    for (const keyword of [
      { $ref: '#' },
      { $dynamicRef: '#' },
      { $recursiveRef: '#' },
      { $defs: { a: { type: 'string' } } },
      { definitions: { a: { type: 'string' } } },
      { $id: 'urn:x' },
      { $anchor: 'a' },
      { $dynamicAnchor: 'a' },
    ]) {
      expect(refused(nested(keyword)), Object.keys(keyword)[0]).toEqual([
        { code: 'invalid_input_schema', path: 'usage.input_schema' },
      ]);
    }
    const res = validateDefinition(
      withUsage({ when_to_use: 'x', input_schema: nested({ $ref: '#' }) }),
      catalog,
      on,
    );
    expect(res.ok ? '' : res.errors[0].message).toContain("input_schema can't use");
  });

  it('REQ-620: input_schema is capped at 8 KiB and each example input at 16 KiB of JSON', () => {
    // {"s":"…"} is 8 bytes plus the string.
    const sized = (bytes: number) => ({ s: 'x'.repeat(bytes - 8) });
    const schemaOf = (bytes: number) => ({
      type: 'object',
      description: 'd'.repeat(bytes - '{"type":"object","description":""}'.length),
    });
    expect(parse({ when_to_use: 'x', input_schema: schemaOf(INPUT_SCHEMA_MAX_BYTES) }).ok).toBe(
      true,
    );
    expect(parse({ when_to_use: 'x', input_schema: schemaOf(INPUT_SCHEMA_MAX_BYTES + 1) }).ok).toBe(
      false,
    );
    const example = (bytes: number) =>
      parse({
        when_to_use: 'x',
        input_schema: { type: 'object' },
        examples: [{ name: 'big', input: sized(bytes) }],
      }).ok;
    expect(example(USAGE_EXAMPLE_MAX_BYTES)).toBe(true);
    expect(example(USAGE_EXAMPLE_MAX_BYTES + 1)).toBe(false);
  });

  it('REQ-620: a deeply nested example is a parse error, not a stack overflow', () => {
    let deep: Record<string, unknown> = {};
    for (let i = 0; i < 200_000; i += 1) deep = { a: deep };
    const res = parse({
      when_to_use: 'x',
      input_schema: { type: 'object' },
      examples: [{ name: 'deep', input: deep }],
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.issues.map((i) => i.path)).toEqual(['usage.examples.0.input']);
  });

  it('REQ-620: an example nested past the depth cap is a parse error even inside the byte cap', () => {
    // About 8,000 levels of [[…]] fit in 16 KiB; JSON.stringify on the way to the database
    // would overflow the stack, so the parse refuses it first.
    let deep: unknown = [];
    for (let i = 0; i < 8_000; i += 1) deep = [deep];
    const res = parse({
      when_to_use: 'x',
      input_schema: { type: 'object' },
      examples: [{ name: 'deep', input: { a: deep } }],
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.issues.map((i) => i.path)).toEqual(['usage.examples.0.input']);
    expect(res.issues[0]?.message).toContain(`nested more than ${String(USAGE_JSON_MAX_DEPTH)}`);
  });

  it('REQ-620: an example at the depth cap still parses', () => {
    let deep: unknown = 1;
    for (let i = 0; i < USAGE_JSON_MAX_DEPTH - 1; i += 1) deep = [deep];
    const atCap = parse({
      when_to_use: 'x',
      input_schema: { type: 'object' },
      examples: [{ name: 'deep', input: { a: deep } }],
    });
    expect(atCap.ok).toBe(true);
    expect(jsonDepthWithin({ a: deep }, USAGE_JSON_MAX_DEPTH)).toBe(true);
    expect(jsonDepthWithin({ a: [deep] }, USAGE_JSON_MAX_DEPTH)).toBe(false);
  });

  it('REQ-620: the size count matches compact JSON and stops past the limit', () => {
    const values: unknown[] = [
      {},
      [],
      { a: 1, b: [true, null, 'é', -1.5e-7], 'k"\\': { x: '\n☃' } },
      [[], [{}], 'π'],
      { n: 1234567890123, z: 0 },
    ];
    for (const v of values) {
      expect(jsonBytesUpTo(v, 1_000_000)).toBe(Buffer.byteLength(JSON.stringify(v), 'utf8'));
    }
    expect(jsonBytesUpTo({ s: 'x'.repeat(100) }, 10)).toBe(11);
  });
  it('REQ-620: input_schema is a small grammar: combinators, url format and object enums are refused with the path', () => {
    const reason = (schema: Record<string, unknown>) => {
      const res = compileInputSchema(schema);
      return res.ok ? null : res.reason;
    };
    // Round-5 review inputs: each value would be checked by 1,340 or 440 subschemas.
    expect(
      reason({
        type: 'object',
        properties: { a: { items: { allOf: Array.from({ length: 1340 }, () => false) } } },
      }),
    ).toContain('#/properties/a/items/allOf: input_schema can\'t use "allOf"');
    expect(reason({ type: 'object', properties: { s: { format: 'url' } } })).toContain(
      '#/properties/s/format: format must be one of',
    );
    for (const keyword of ['anyOf', 'oneOf', 'not', 'if', 'contains', 'prefixItems']) {
      expect(reason({ type: 'object', [keyword]: {} }), keyword).toContain(`"${keyword}"`);
    }
    expect(reason({ type: 'object', properties: { a: { const: { x: 1 } } } })).toContain(
      'const must be',
    );
    expect(reason({ type: 'object', additionalProperties: false, required: ['a'] })).toBeNull();
  });

  it('REQ-620: each grammar rule refuses its bad value with the path that breaks it', () => {
    const reason = (schema: Record<string, unknown>) => {
      const res = compileInputSchema(schema);
      return res.ok ? null : res.reason;
    };
    const many = (n: number) => Array.from({ length: n }, (_, i) => `p${String(i)}`);
    const cases: [Record<string, unknown>, string][] = [
      [{ title: 1 }, '#/title: must be a string'],
      [
        { properties: { a: { minLength: -1 } } },
        '#/properties/a/minLength: must be a whole number',
      ],
      [{ properties: { a: { minLength: 1.5 } } }, 'must be a whole number'],
      [{ properties: { a: { maximum: '9' } } }, '#/properties/a/maximum: must be a number'],
      [{ properties: { a: { multipleOf: 0 } } }, 'must be greater than 0'],
      [{ $schema: 'http://json-schema.org/draft-07/schema#' }, '#/$schema: only'],
      [
        { properties: { a: { $schema: 'https://json-schema.org/draft/2020-12/schema' } } },
        'can\'t use "$schema"',
      ],
      [{ properties: { a: { type: [] } } }, 'must name JSON types'],
      [{ properties: { a: { type: 'date' } } }, 'must name JSON types'],
      [{ properties: { a: { type: ['string', 'string'] } } }, 'names a type twice'],
      [{ properties: { a: { format: 7 } } }, 'format must be one of'],
      [{ properties: { a: { enum: [] } } }, 'enum must list'],
      [{ properties: { a: { enum: 'x' } } }, 'enum must list'],
      [{ properties: { a: { enum: many(101) } } }, 'enum lists at most 100 values'],
      [{ required: 'a' }, '#/required: required must list property names'],
      [{ required: [1] }, 'required must list property names'],
      [{ required: ['a', 'a'] }, '#/required: names a property twice'],
      [{ required: many(101) }, 'required lists at most 100 names'],
      [{ properties: [] }, '#/properties: properties must be an object'],
      [{ properties: Object.fromEntries(many(101).map((p) => [p, {}])) }, 'at most 100 properties'],
      [{ properties: { a: 'string' } }, '#/properties/a: a subschema must be an object'],
      [
        { additionalProperties: { pattern: 'x' } },
        "#/additionalProperties/pattern: input_schema can't use",
      ],
      [{ properties: { a: { items: { uniqueItems: true } } } }, '#/properties/a/items/uniqueItems'],
    ];
    for (const [extra, expected] of cases) {
      expect(reason({ type: 'object', ...extra }), JSON.stringify(extra).slice(0, 80)).toContain(
        expected,
      );
    }
    expect(reason({ type: 'string' })).toContain('root of input_schema');
    expect(reason({ type: 'object', additionalProperties: true, $comment: 'ok' })).toBeNull();
  });

  it('REQ-620: a property name with a lone surrogate is refused with its path, not a URIError', () => {
    const reason = (schema: Record<string, unknown>) => {
      const res = compileInputSchema(schema);
      return res.ok ? null : res.reason;
    };
    expect(reason({ type: 'object', properties: { '\ud800': { type: 'string' } } })).toBe(
      '#/properties: a property name is not well-formed Unicode',
    );
    expect(reason({ type: 'object', properties: { '☃\u{1F600}': { type: 'string' } } })).toBeNull();
  });

  it('REQ-620: depth, property count and enum length are bounded per subschema', () => {
    const reason = (schema: Record<string, unknown>) => {
      const res = compileInputSchema(schema);
      return res.ok ? null : res.reason;
    };
    let deep: Record<string, unknown> = { type: 'string' };
    for (let i = 0; i < INPUT_SCHEMA_LIMITS.depth; i++) deep = { items: deep };
    expect(reason({ type: 'object', properties: { a: deep } })).toContain('nested more than');
    const props = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${String(i)}`, {}]));
    expect(
      reason({ type: 'object', properties: props(INPUT_SCHEMA_LIMITS.properties) }),
    ).toBeNull();
    expect(
      reason({ type: 'object', properties: props(INPUT_SCHEMA_LIMITS.properties + 1) }),
    ).toContain('at most');
    const values = (n: number) => Array.from({ length: n }, (_, i) => i);
    expect(
      reason({ type: 'object', properties: { e: { enum: values(INPUT_SCHEMA_LIMITS.enum + 1) } } }),
    ).toContain('enum lists at most');
  });

  it('REQ-620: the worst legal schema checks a 1 MiB-sized body in well under a second', () => {
    const props = Object.fromEntries(
      Array.from({ length: INPUT_SCHEMA_LIMITS.properties }, (_, i) => [
        `p${String(i)}`,
        { type: 'string', maxLength: 3 },
      ]),
    );
    const compiled = compileInputSchema({
      type: 'object',
      properties: { a: { type: 'array', items: { type: 'object', properties: props } } },
    });
    if (!compiled.ok) throw new Error(compiled.reason);
    // 350k empty objects is about 1 MiB of JSON: each is checked against 100 properties once.
    const body = { a: Array.from({ length: 350_000 }, () => ({})) };
    const started = performance.now();
    expect(compiled.validate(body)).toBe(true);
    // Measured at about 10 ms, and near 1 s under coverage on a CI runner. The danger this guards
    // is a check that takes minutes on 1 MiB, so the ceiling is a few seconds.
    expect(performance.now() - started).toBeLessThan(3_000);
    // Errors stop at the first one, so a body that fails everywhere is as cheap.
    const failing = { a: Array.from({ length: 350_000 }, () => ({ p0: 'toolong' })) };
    expect(compiled.validate(failing)).toBe(false);
    expect(compiled.validate.errors).toHaveLength(1);
  });
  it('REQ-620: input_schema bounds hold exactly at the limit', () => {
    const ok = (schema: Record<string, unknown>) => compileInputSchema(schema).ok;
    const nest = (levels: number) => {
      let inner: Record<string, unknown> = { type: 'string' };
      for (let i = 1; i < levels; i++) inner = { items: inner };
      return inner;
    };
    // The root is level 1, so properties.a holds levels 2 and down.
    expect(ok({ type: 'object', properties: { a: nest(INPUT_SCHEMA_LIMITS.depth - 1) } })).toBe(
      true,
    );
    expect(ok({ type: 'object', properties: { a: nest(INPUT_SCHEMA_LIMITS.depth) } })).toBe(false);
    const names = (n: number) => Array.from({ length: n }, (_, i) => `p${String(i)}`);
    expect(ok({ type: 'object', required: names(INPUT_SCHEMA_LIMITS.properties) })).toBe(true);
    expect(ok({ type: 'object', required: names(INPUT_SCHEMA_LIMITS.properties + 1) })).toBe(false);
    expect(
      ok({ type: 'object', properties: { e: { enum: names(INPUT_SCHEMA_LIMITS.enum) } } }),
    ).toBe(true);
    expect(ok({ type: 'object', required: ['a', 'a'] })).toBe(false);
    expect(ok({ type: 'object', properties: { n: { multipleOf: 0 } } })).toBe(false);
    expect(ok({ $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object' })).toBe(
      true,
    );
    expect(ok({ type: 'object', properties: { a: { $schema: 'x' } } })).toBe(false);
  });

  it('REQ-620: properties are own properties, never read off the prototype', () => {
    const check = (schema: Record<string, unknown>, body: Record<string, unknown>) => {
      const res = compileInputSchema(schema);
      if (!res.ok) throw new Error(res.reason);
      return res.validate(body);
    };
    expect(check({ type: 'object', required: ['constructor', 'toString'] }, {})).toBe(false);
    expect(
      check({ type: 'object', properties: { constructor: { type: 'string' } } }, { text: 'hi' }),
    ).toBe(true);
    expect(
      check(
        { type: 'object', properties: { meta: { properties: { constructor: { enum: ['x'] } } } } },
        { meta: {} },
      ),
    ).toBe(true);
  });

  it('REQ-620: multipleOf compares decimals, so money amounts work', () => {
    const res = compileInputSchema({
      type: 'object',
      properties: { amount: { type: 'number', multipleOf: 0.01 } },
    });
    if (!res.ok) throw new Error(res.reason);
    expect(res.validate({ amount: 0.07 })).toBe(true);
    expect(res.validate({ amount: 0.29 })).toBe(true);
    expect(res.validate({ amount: 0.295 })).toBe(false);
  });

  it('REQ-620: every allowed format checks a 1 MiB hostile string in linear time', () => {
    const units = ['t', ' ', 'a.', 'a@', ':0', '-', '1', 'Z'];
    for (const format of INPUT_SCHEMA_FORMATS) {
      const res = compileInputSchema({ type: 'object', properties: { s: { format } } });
      if (!res.ok) throw new Error(res.reason);
      for (const unit of units) {
        const s = `${unit.repeat((1024 * 1024) / unit.length)}\u0000`;
        const started = performance.now();
        res.validate({ s });
        // Measured at about 60 ms for the slowest (date-time on "t"), slower under coverage; a
        // backtracking regex on 1 MiB runs for minutes, so a few seconds still catches it.
        expect(performance.now() - started, `${format} on ${unit}`).toBeLessThan(3_000);
      }
    }
  });
});
