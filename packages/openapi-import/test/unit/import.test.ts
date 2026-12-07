import { readFileSync } from 'node:fs';
import { createAjv } from '@relay/engine';
import { describe, expect, it } from 'vitest';
import {
  importOpenApi,
  OPENAPI_IMPORT_LIMITS,
  standaloneSchema,
  type ImportedOperation,
  type ImportedSpec,
  type ImportResult,
  compileCheck,
  type Json,
  type JsonObject,
} from '../../src/index.js';

const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

function imported(result: ImportResult): ImportedSpec {
  if (!result.ok) throw new Error(`refused: ${result.code} ${result.message}`);
  return result.spec;
}

function op(spec: ImportedSpec, id: string): ImportedOperation {
  const found = spec.operations.find((o) => o.id === id);
  if (found === undefined) throw new Error(`no operation ${id}`);
  return found;
}

function validator(spec: ImportedSpec, o: ImportedOperation, which: 'params' | 'output') {
  const schema = which === 'params' ? o.params_schema : o.output_schema;
  const full = standaloneSchema(schema, o.defs, spec.defs);
  if (typeof full !== 'boolean' && !isRecord(full)) throw new Error('not a schema');
  return createAjv().compile(full);
}

function isRecord(value: Json | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The property object of an object schema, checked rather than cast. */
function propertiesOf(schema: Json | undefined): JsonObject {
  const props = isRecord(schema) ? schema['properties'] : undefined;
  if (!isRecord(props)) throw new Error('no properties');
  return props;
}

/** A minimal 3.0 spec with one operation per entry in `paths`. */
function spec(extra: Record<string, unknown>, version = '3.0.3'): string {
  return JSON.stringify({
    openapi: version,
    info: { title: 'T', version: '1' },
    paths: {},
    ...extra,
  });
}

function oneOp(responseSchema: unknown, components: Record<string, unknown> = {}): string {
  return spec({
    paths: {
      '/x': {
        get: {
          operationId: 'getX',
          responses: {
            '200': {
              description: 'ok',
              content: { 'application/json': { schema: responseSchema } },
            },
          },
        },
      },
    },
    components: { schemas: components },
  });
}

function refusal(result: ImportResult): string {
  if (result.ok) throw new Error('expected a refusal');
  return result.code;
}

describe('importOpenApi', () => {
  it('REQ-493: turns each OpenAPI 3.0 operation into a typed step with params, output and a plain name', () => {
    const s = imported(importOpenApi(fixture('pets-3.0.json')));
    expect(s.title).toBe('Pets');
    expect(s.servers).toEqual(['https://pets.example.com/v1']);
    expect(s.operations.map((o) => [o.id, o.name, o.method, o.path])).toEqual([
      ['listPets', 'List pets', 'get', '/pets'],
      ['createPet', 'Add a pet', 'post', '/pets'],
      ['showPet', 'Show one pet', 'get', '/pets/{petId}'],
      ['deletePet', 'deletePet', 'delete', '/pets/{petId}'],
    ]);
    const list = op(s, 'listPets');
    expect(list.params_schema).toEqual({
      type: 'object',
      properties: {
        query: {
          type: 'object',
          properties: { limit: { type: 'integer', minimum: 1, maximum: 100 } },
          additionalProperties: false,
        },
        header: {
          type: 'object',
          properties: { 'x-trace-id': { type: 'string', format: 'uuid' } },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    });
    expect(list.defs).toEqual(['NewPet', 'Pet']);
    const output = validator(s, list, 'output');
    expect(output([{ id: 1, name: 'Rex', tag: null, kind: 'dog' }])).toBe(true);
    expect(output([{ id: 0, name: 'Rex' }])).toBe(false);
    expect(output([{ name: 'Rex' }])).toBe(false);

    const create = validator(s, op(s, 'createPet'), 'params');
    expect(create({ body: { name: 'Tom', kind: null } })).toBe(true);
    expect(create({})).toBe(false);
    expect(create({ body: { name: 'Tom', kind: 'fish' } })).toBe(false);

    const show = validator(s, op(s, 'showPet'), 'params');
    expect(show({ path: { petId: 'p1' } })).toBe(true);
    expect(show({})).toBe(false);
    expect(op(s, 'deletePet').output_schema).toEqual({});
  });

  it('REQ-493: reads an OpenAPI 3.1 YAML spec to the same steps as its 3.0 JSON twin', () => {
    const v30 = imported(importOpenApi(fixture('pets-3.0.json')));
    const v31 = imported(importOpenApi(fixture('pets-3.1.yaml')));
    expect(v31.openapi).toBe('3.1.0');
    expect(v31.operations.map((o) => o.id)).toEqual(v30.operations.map((o) => o.id));
    for (const o of v31.operations) {
      const twin = op(v30, o.id);
      for (const which of ['params', 'output'] as const) {
        const a = validator(v31, o, which);
        const b = validator(v30, twin, which);
        for (const sample of [
          { path: { petId: 'p' } },
          { body: { name: 'a', tag: null } },
          [{ id: 3, name: 'x', kind: null }],
          [{ id: 0, name: 'x' }],
          {},
        ]) {
          expect([o.id, which, a(sample)]).toEqual([o.id, which, b(sample)]);
        }
      }
    }
  });

  it('REQ-493: converts 3.0 nullable and boolean exclusive bounds to 2020-12', () => {
    const s = imported(
      importOpenApi(
        oneOp({
          type: 'object',
          properties: {
            a: { type: 'integer', nullable: true, maximum: 9, exclusiveMaximum: false },
            b: { nullable: true, allOf: [{ type: 'string' }] },
            c: { type: 'number', minimum: 1, exclusiveMinimum: true },
          },
        }),
      ),
    );
    expect(op(s, 'getX').output_schema).toEqual({
      type: 'object',
      properties: {
        a: { type: ['integer', 'null'], maximum: 9 },
        b: { anyOf: [{ allOf: [{ type: 'string' }] }, { type: 'null' }] },
        c: { type: 'number', exclusiveMinimum: 1 },
      },
    });
  });

  it('REQ-493: keeps a cyclic schema as a reference so it stays finite and still validates', () => {
    const s = imported(
      importOpenApi(
        oneOp(
          { $ref: '#/components/schemas/Node' },
          {
            Node: {
              type: 'object',
              required: ['name'],
              properties: {
                name: { type: 'string' },
                children: { type: 'array', items: { $ref: '#/components/schemas/Node' } },
                other: { $ref: '#/components/schemas/Other' },
              },
            },
            Other: { oneOf: [{ $ref: '#/components/schemas/Node' }, { type: 'integer' }] },
          },
        ),
      ),
    );
    const o = op(s, 'getX');
    expect(o.defs).toEqual(['Node', 'Other']);
    const check = validator(s, o, 'output');
    expect(check({ name: 'a', children: [{ name: 'b', children: [] }], other: 3 })).toBe(true);
    expect(check({ name: 'a', children: [{ children: [] }] })).toBe(false);
  });

  it('REQ-493: drops regexes, OpenAPI-only keywords and unknown formats, and says which', () => {
    const s = imported(
      importOpenApi(
        oneOp({
          type: 'object',
          discriminator: { propertyName: 'kind' },
          xml: { name: 'x' },
          'x-internal': true,
          example: { a: 'b' },
          properties: {
            a: { type: 'string', pattern: '^(a+)+$', format: 'mystery' },
          },
          patternProperties: { '^x': { type: 'string' } },
          $comment: 'kept out',
        }),
      ),
    );
    expect(op(s, 'getX').output_schema).toEqual({
      type: 'object',
      properties: { a: { type: 'string' } },
    });
    expect(s.warnings).toEqual([
      'dropped "pattern": regular expressions from a spec are not run',
      'dropped format mystery: not one Relay checks',
      'dropped "patternProperties": regular expressions from a spec are not run',
      'dropped keyword $comment: not part of the schema subset Relay imports',
    ]);
  });

  it('REQ-493: keeps a __proto__ property as a plain key, from JSON and from YAML', () => {
    const json = imported(
      importOpenApi(oneOp({ type: 'object', properties: { ['__proto__']: { type: 'string' } } })),
    );
    const out = propertiesOf(op(json, 'getX').output_schema);
    expect(Object.keys(out)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    const yaml = [
      'openapi: 3.1.0',
      'info: { title: T, version: "1" }',
      'paths:',
      '  /x:',
      '    get:',
      '      responses:',
      '        "200":',
      '          description: ok',
      '          content:',
      '            application/json:',
      '              schema: { type: object, properties: { __proto__: { type: string } } }',
    ].join('\n');
    const y = imported(importOpenApi(yaml));
    const props = propertiesOf(y.operations[0]?.output_schema);
    expect(Object.keys(props)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(props)).toBe(Object.prototype);
    expect(Reflect.get({}, 'type')).toBeUndefined();
  });

  it('REQ-493: lets an operation parameter replace a path-level one and ignores Authorization and cookies', () => {
    const s = imported(
      importOpenApi(
        spec({
          paths: {
            '/a/{id}': {
              parameters: [
                { name: 'id', in: 'path', schema: { type: 'string' } },
                { name: 'q', in: 'query', schema: { type: 'string' } },
              ],
              get: {
                parameters: [
                  { name: 'q', in: 'query', required: true, schema: { type: 'integer' } },
                  { name: 'Authorization', in: 'header', schema: { type: 'string' } },
                  { name: 'session', in: 'cookie', schema: { type: 'string' } },
                ],
                responses: {},
              },
            },
          },
        }),
      ),
    );
    const o = s.operations[0];
    expect(o?.id).toBe('get_a_id');
    expect(o?.name).toBe('GET /a/{id}');
    expect(o?.params_schema).toEqual({
      type: 'object',
      properties: {
        path: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
          additionalProperties: false,
        },
        query: {
          type: 'object',
          properties: { q: { type: 'integer' } },
          required: ['q'],
          additionalProperties: false,
        },
      },
      required: ['path', 'query'],
      additionalProperties: false,
    });
    expect(s.warnings).toContain(
      'dropped cookie parameters: steps send path, query, header and body only',
    );
  });

  it('REQ-493: gives repeated or odd operationIds unique safe ids', () => {
    const responses = {};
    const s = imported(
      importOpenApi(
        spec({
          paths: {
            '/a': {
              get: { operationId: 'pets.list', responses },
              post: { operationId: 'pets.list', responses },
            },
            '/b': { get: { operationId: '!!!', responses } },
          },
        }),
      ),
    );
    expect(s.operations.map((o) => o.id)).toEqual(['pets_list', 'pets_list_2', 'get']);
  });

  it('REQ-493: skips an operation it cannot type and imports the rest', () => {
    const ok = { '200': { description: 'ok' } };
    const s = imported(
      importOpenApi(
        spec({
          paths: {
            '/fine': { get: { operationId: 'fine', responses: ok } },
            '/deep-ref': {
              get: {
                operationId: 'deepRef',
                responses: {
                  '200': {
                    description: 'ok',
                    content: {
                      'application/json': {
                        schema: { $ref: '#/components/schemas/A/properties/b' },
                      },
                    },
                  },
                },
              },
            },
            '/missing': {
              get: {
                operationId: 'missing',
                parameters: [{ $ref: '#/components/parameters/Nope' }],
                responses: ok,
              },
            },
            '/form': {
              post: {
                operationId: 'form',
                requestBody: {
                  required: true,
                  content: { 'multipart/form-data': { schema: { type: 'object' } } },
                },
                responses: ok,
              },
            },
            '/loop': {
              get: {
                operationId: 'loop',
                parameters: [{ $ref: '#/components/parameters/L1' }],
                responses: ok,
              },
            },
            '/bad': {
              get: {
                operationId: 'bad',
                responses: {
                  '200': {
                    description: 'ok',
                    content: {
                      'application/json': { schema: { $ref: '#/components/schemas/Bad' } },
                    },
                  },
                },
              },
            },
          },
          components: {
            schemas: { A: { type: 'object' }, Bad: { type: 'file' } },
            parameters: {
              L1: { $ref: '#/components/parameters/L2' },
              L2: { $ref: '#/components/parameters/L1' },
            },
          },
        }),
      ),
    );
    expect(s.operations.map((o) => o.id)).toEqual(['fine']);
    expect(s.skipped.map((k) => [k.operation, k.reason])).toEqual([
      ['GET /deep-ref', 'unsupported_ref'],
      ['GET /missing', 'missing_ref'],
      ['POST /form', 'unsupported_body'],
      ['GET /loop', 'unsupported_ref'],
      ['GET /bad', 'invalid_schema'],
    ]);
    expect(s.defs).toEqual({});
  });

  it('REQ-493: returns only the shared defs some imported operation reaches', () => {
    const s = imported(importOpenApi(fixture('pets-3.0.json')));
    expect(Object.keys(s.defs).sort()).toEqual(['NewPet', 'Pet']);
  });

  it('REQ-493: refuses a spec over the size cap, as text or once YAML aliases expand', () => {
    const big = spec({ info: { title: 'x'.repeat(OPENAPI_IMPORT_LIMITS.maxBytes), version: '1' } });
    expect(refusal(importOpenApi(big))).toBe('too_large');
    const chunk = 'y'.repeat(Math.ceil(OPENAPI_IMPORT_LIMITS.maxBytes / 90));
    const yaml = [
      'openapi: 3.1.0',
      `x-big: &big "${chunk}"`,
      'x-copies:',
      ...Array.from({ length: 95 }, () => '  - *big'),
      'paths: {}',
    ].join('\n');
    expect(Buffer.byteLength(yaml)).toBeLessThan(OPENAPI_IMPORT_LIMITS.maxYamlBytes);
    expect(refusal(importOpenApi(yaml))).toBe('too_large');
  });

  it('REQ-493: refuses a billion-laughs YAML spec and a self-referencing alias', () => {
    const laughs = [
      'a: &a ["lol","lol","lol","lol","lol","lol","lol","lol","lol"]',
      'b: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a]',
      'c: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b]',
      'd: &d [*c,*c,*c,*c,*c,*c,*c,*c,*c]',
      'e: &e [*d,*d,*d,*d,*d,*d,*d,*d,*d]',
      'f: &f [*e,*e,*e,*e,*e,*e,*e,*e,*e]',
      'g: &g [*f,*f,*f,*f,*f,*f,*f,*f,*f]',
      'h: &h [*g,*g,*g,*g,*g,*g,*g,*g,*g]',
      'i: &i [*h,*h,*h,*h,*h,*h,*h,*h,*h]',
    ].join('\n');
    expect(refusal(importOpenApi(laughs))).toBe('invalid_document');
    expect(refusal(importOpenApi('openapi: 3.1.0\nloop: &l [*l]\n'))).toBe('too_deep');
  });

  it('REQ-493: refuses remote and file references without fetching them', () => {
    for (const ref of [
      'https://evil.example.com/schema.json',
      'other.yaml#/components/schemas/A',
      '//evil.example.com/x',
    ]) {
      expect(refusal(importOpenApi(oneOp({ $ref: ref })))).toBe('remote_ref');
    }
    const responseRef = spec({
      paths: { '/x': { get: { responses: { '200': { $ref: 'https://evil.example.com/r' } } } } },
    });
    expect(refusal(importOpenApi(responseRef))).toBe('remote_ref');
    const pathRef = spec({ paths: { '/x': { $ref: 'paths.yaml#/x' } } });
    expect(refusal(importOpenApi(pathRef))).toBe('remote_ref');
  });

  it('REQ-493: reads "$ref" as a reference only where a schema or reference object can be', () => {
    const named = imported(
      importOpenApi(
        oneOp({
          type: 'object',
          properties: { $ref: { type: 'string', example: { $ref: 'http://x' } } },
          default: { $ref: 'http://y' },
        }),
      ),
    );
    expect(Object.keys(propertiesOf(op(named, 'getX').output_schema))).toEqual(['$ref']);
    const dynamic = imported(importOpenApi(oneOp({ $dynamicRef: 'http://evil.example.com/x' })));
    expect(op(dynamic, 'getX').output_schema).toEqual({});
  });

  it('REQ-493: refuses more than 2,000 operations', () => {
    const paths = Object.fromEntries(
      Array.from({ length: 1001 }, (_, i) => [
        `/p${String(i)}`,
        { get: { responses: {} }, post: { responses: {} } },
      ]),
    );
    expect(refusal(importOpenApi(spec({ paths })))).toBe('too_many_operations');
    const exact = Object.fromEntries(Object.entries(paths).slice(0, 1000));
    expect(imported(importOpenApi(spec({ paths: exact }))).operations).toHaveLength(2000);
  });

  it('REQ-493: refuses huge enums, over-deep schemas and documents', () => {
    const values = Array.from({ length: OPENAPI_IMPORT_LIMITS.maxEnumValues + 1 }, (_, i) => i);
    expect(refusal(importOpenApi(oneOp({ enum: values })))).toBe('enum_too_large');
    let deep: Json = { type: 'string' };
    for (let i = 0; i < 70; i += 1) deep = { type: 'array', items: deep };
    expect(refusal(importOpenApi(oneOp(deep)))).toBe('schema_too_deep');
    const nested = `${'['.repeat(200)}${']'.repeat(200)}`;
    expect(refusal(importOpenApi(`{"openapi":"3.0.0","x":${nested}}`))).toBe('too_deep');
  });

  it('REQ-493: refuses Swagger 2.0, non-specs and specs with no operations', () => {
    expect(refusal(importOpenApi(JSON.stringify({ swagger: '2.0', paths: {} })))).toBe(
      'unsupported_version',
    );
    expect(refusal(importOpenApi(spec({}, '3.2.0')))).toBe('unsupported_version');
    expect(refusal(importOpenApi('{"openapi": '))).toBe('invalid_document');
    expect(refusal(importOpenApi('- a\n- b\n'))).toBe('invalid_document');
    expect(refusal(importOpenApi('openapi: 3.1.0\n---\nopenapi: 3.1.0\n'))).toBe(
      'invalid_document',
    );
    expect(refusal(importOpenApi('openapi: 3.1.0\nx: .inf\n'))).toBe('invalid_document');
    expect(refusal(importOpenApi(spec({})))).toBe('no_operations');
  });

  it('REQ-493: refuses a spec whose shared components would copy past the output cap', () => {
    const big = Object.fromEntries(
      Array.from({ length: 4000 }, (_, i) => [`p${String(i)}`, { type: 'string' }]),
    );
    const paths = Object.fromEntries(
      Array.from({ length: 2000 }, (_, i) => [
        `/p${String(i)}`,
        { get: { responses: { '200': { $ref: '#/components/responses/Big' } } } },
      ]),
    );
    const text = spec({
      paths,
      components: {
        responses: {
          Big: {
            description: 'big',
            content: { 'application/json': { schema: { type: 'object', properties: big } } },
          },
        },
      },
    });
    expect(Buffer.byteLength(text)).toBeLessThan(OPENAPI_IMPORT_LIMITS.maxBytes);
    const started = performance.now();
    expect(refusal(importOpenApi(text))).toBe('output_too_large');
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it('REQ-493: drops keywords Ajv strict mode would refuse or that cost n² to check, so every step compiles', () => {
    const s = imported(
      importOpenApi(
        oneOp({
          type: 'object',
          then: { required: ['a'] },
          properties: {
            list: { type: 'array', minContains: 2, uniqueItems: true, items: { type: 'object' } },
            cond: { if: { type: 'string' } },
          },
        }),
      ),
    );
    expect(op(s, 'getX').output_schema).toEqual({
      type: 'object',
      properties: { list: { type: 'array', items: { type: 'object' } }, cond: {} },
    });
    expect(s.warnings).toEqual([
      'dropped "then": it means nothing on its own',
      'dropped "minContains": it means nothing on its own',
      'dropped "uniqueItems": it is not checked',
      'dropped "if": it means nothing on its own',
    ]);
    for (const o of [
      ...s.operations,
      ...imported(importOpenApi(fixture('pets-3.0.json'))).operations,
    ]) {
      expect(() => validator(s, o, 'params')).not.toThrow();
    }
  });

  it('REQ-493: warns where nullable is lost: in a 3.1 spec and beside a 3.0 $ref', () => {
    const v31 = imported(
      importOpenApi(oneOp({ type: 'string', nullable: true }).replace('3.0.3', '3.1.0')),
    );
    expect(op(v31, 'getX').output_schema).toEqual({ type: 'string' });
    expect(v31.warnings).toEqual(['dropped "nullable": OpenAPI 3.1 spells it as a "null" type']);
    const v30 = imported(
      importOpenApi(
        oneOp({ $ref: '#/components/schemas/A', nullable: true }, { A: { type: 'string' } }),
      ),
    );
    expect(v30.warnings).toEqual(['ignored "nullable" beside a $ref, as OpenAPI 3.0 says']);
  });

  it('REQ-493: lowercases header names, ignores Accept and Content-Type, drops optional non-JSON bodies', () => {
    const s = imported(
      importOpenApi(
        spec({
          paths: {
            '/u': {
              post: {
                parameters: [
                  {
                    name: 'X-Request-Id',
                    in: 'header',
                    required: true,
                    schema: { type: 'string' },
                  },
                  { name: 'Accept', in: 'header', schema: { type: 'string' } },
                  { name: 'Content-Type', in: 'header', schema: { type: 'string' } },
                ],
                requestBody: { content: { 'text/plain': { schema: { type: 'string' } } } },
                responses: {},
              },
            },
          },
        }),
      ),
    );
    expect(s.operations[0]?.params_schema).toEqual({
      type: 'object',
      properties: {
        header: {
          type: 'object',
          properties: { 'x-request-id': { type: 'string' } },
          required: ['x-request-id'],
          additionalProperties: false,
        },
      },
      required: ['header'],
      additionalProperties: false,
    });
    expect(s.warnings).toEqual(['dropped optional request bodies that are not JSON']);
  });

  it('REQ-493: takes the output from 200 before 201 before 2XX', () => {
    const json = (type: string) => ({
      description: type,
      content: { 'application/json': { schema: { type } } },
    });
    const outputFor = (responses: Record<string, unknown>): Json =>
      imported(importOpenApi(spec({ paths: { '/x': { get: { responses } } } }))).operations[0]
        ?.output_schema ?? null;
    expect(
      outputFor({ '2XX': json('array'), '201': json('string'), '200': json('integer') }),
    ).toEqual({ type: 'integer' });
    expect(outputFor({ '2XX': json('array'), '201': json('string') })).toEqual({ type: 'string' });
    expect(outputFor({ '2XX': json('array'), '400': json('string') })).toEqual({ type: 'array' });
    expect(outputFor({ '204': { description: 'none' }, '202': json('boolean') })).toEqual({
      type: 'boolean',
    });
  });

  it('REQ-493: skips a parameter without a name or location, and follows at most 8 reference hops', () => {
    const chain = (hops: number) =>
      Object.fromEntries(
        Array.from({ length: hops + 1 }, (_, i) => [
          `P${String(i)}`,
          i === hops
            ? { name: 'q', in: 'query', schema: { type: 'string' } }
            : { $ref: `#/components/parameters/P${String(i + 1)}` },
        ]),
      );
    const withChain = (hops: number) =>
      importOpenApi(
        spec({
          paths: {
            '/x': { get: { parameters: [{ $ref: '#/components/parameters/P0' }], responses: {} } },
            '/y': { get: { parameters: [{ in: 'query' }], responses: {} } },
            '/z': { get: { parameters: [{ name: 'q', in: 'body' }], responses: {} } },
          },
          components: { parameters: chain(hops) },
        }),
      );
    // The operation's own $ref plus 7 more is 8 hops.
    const eight = imported(withChain(7));
    expect(eight.operations.map((o) => o.path)).toEqual(['/x']);
    expect(eight.skipped.map((k) => [k.operation, k.reason])).toEqual([
      ['GET /y', 'invalid_operation'],
      ['GET /z', 'invalid_operation'],
    ]);
    const nine = imported(withChain(8));
    expect(nine.skipped.map((k) => [k.operation, k.reason])[0]).toEqual([
      'GET /x',
      'unsupported_ref',
    ]);
  });

  it('REQ-493: refuses more than 10,000 component schemas', () => {
    const schemas = Object.fromEntries(
      Array.from({ length: OPENAPI_IMPORT_LIMITS.maxComponentSchemas + 1 }, (_, i) => [
        `S${String(i)}`,
        {},
      ]),
    );
    expect(refusal(importOpenApi(oneOp({}, schemas)))).toBe('too_many_schemas');
  });

  it('REQ-493: reads JSON saved with a byte-order mark and trims server URLs', () => {
    const s = imported(
      importOpenApi(
        `\uFEFF${spec({
          servers: [{ url: '  https://api.example.com  ' }, { url: '' }, { url: 'x'.repeat(3000) }],
          paths: { '/x': { get: { responses: {} } } },
        })}`,
      ),
    );
    expect(s.servers).toEqual(['https://api.example.com']);
  });

  it('REQ-493: drops the quadratic url format and enums or consts holding objects', () => {
    const s = imported(
      importOpenApi(
        oneOp({
          type: 'object',
          properties: {
            link: { type: 'string', format: 'url' },
            shape: { enum: [{ a: 1 }, 'b'] },
            fixed: { const: [1, 2] },
            kind: { enum: ['a', 'b', 1, null] },
          },
        }),
      ),
    );
    expect(op(s, 'getX').output_schema).toEqual({
      type: 'object',
      properties: {
        link: { type: 'string' },
        shape: {},
        fixed: {},
        kind: { enum: ['a', 'b', 1, null] },
      },
    });
    expect(s.warnings).toEqual([
      'dropped format url: not one Relay checks',
      'dropped an enum with object or array values: it is not checked',
      'dropped a const with an object or array value: it is not checked',
    ]);
  });

  it('REQ-493: cuts each step check down to the linear input grammar and keeps it sound', () => {
    const s = imported(importOpenApi(fixture('pets-3.0.json')));
    expect(op(s, 'createPet').params_check).toEqual({
      type: 'object',
      properties: {
        body: {
          type: 'object',
          properties: {
            name: { type: 'string', maxLength: 80 },
            tag: { type: ['string', 'null'] },
            kind: { type: ['string', 'null'], enum: ['cat', 'dog', null] },
          },
          required: ['name'],
        },
      },
      required: ['body'],
      additionalProperties: false,
    });
    // Pet is allOf [NewPet, {id}]: the check merges both parts.
    expect(op(s, 'showPet').output_check).toEqual({
      type: 'object',
      properties: {
        id: { type: 'integer', exclusiveMinimum: 0 },
        name: { type: 'string', maxLength: 80 },
        tag: { type: ['string', 'null'] },
        kind: { type: ['string', 'null'], enum: ['cat', 'dog', null] },
      },
      required: ['id', 'name'],
    });
    for (const o of s.operations) {
      for (const which of ['params', 'output'] as const) {
        const compiled = compileCheck(which === 'params' ? o.params_check : o.output_check);
        expect(compiled.ok).toBe(true);
        if (!compiled.ok) continue;
        const full = validator(s, o, which);
        for (const sample of [
          { path: { petId: 'p' } },
          { body: { name: 'a', tag: null } },
          { id: 3, name: 'x', kind: null },
          [{ id: 3, name: 'x' }],
          { query: { limit: 5 }, header: { 'x-trace-id': '0c6b1d0e-7a39-4b5c-9a43-2b4a6e3f1c11' } },
        ]) {
          // Sound: whatever the full schema accepts, the check accepts too.
          if (full(sample))
            expect([o.id, which, compiled.validate({ value: sample })]).toEqual([
              o.id,
              which,
              true,
            ]);
        }
      }
    }
  });

  it('REQ-493: leaves combinators unchecked and stops at the grammar depth, so the check accepts every valid value', () => {
    const s = imported(
      importOpenApi(
        oneOp(
          { $ref: '#/components/schemas/Expr' },
          {
            Expr: { oneOf: [{ type: 'number' }, { $ref: '#/components/schemas/Sum' }] },
            Sum: {
              type: 'object',
              required: ['left', 'right'],
              properties: {
                left: { $ref: '#/components/schemas/Expr' },
                right: { $ref: '#/components/schemas/Expr' },
              },
              additionalProperties: false,
            },
          },
        ),
      ),
    );
    const o = op(s, 'getX');
    expect(o.output_check).toEqual({});
    const compiled = compileCheck(o.output_check);
    if (!compiled.ok) throw new Error(compiled.reason);
    let deep: unknown = 1;
    for (let i = 0; i < 40; i += 1) deep = { left: deep, right: 2 };
    expect(validator(s, o, 'output')(deep)).toBe(true);
    expect(compiled.validate({ value: deep })).toBe(true);

    const nested = imported(
      importOpenApi(
        oneOp(
          { $ref: '#/components/schemas/Node' },
          {
            Node: {
              type: 'object',
              required: ['name'],
              properties: {
                name: { type: 'string' },
                child: { $ref: '#/components/schemas/Node' },
              },
              additionalProperties: false,
            },
          },
        ),
      ),
    );
    const n = op(nested, 'getX');
    const check = compileCheck(n.output_check);
    if (!check.ok) throw new Error(check.reason);
    let chain: unknown = { name: 'leaf' };
    for (let i = 0; i < 30; i += 1) chain = { name: String(i), child: chain };
    expect(check.validate({ value: chain })).toBe(true);
    expect(check.validate({ value: { child: { name: 'x' } } })).toBe(false);
    expect(check.validate({ value: { name: 'x', extra: 1 } })).toBe(false);
  });

  it('REQ-493: keeps run-time checks linear for schemas built to make validation slow', () => {
    const json = (schema: unknown) => ({
      description: 'ok',
      content: { 'application/json': { schema } },
    });
    const ref = (n: string) => ({ $ref: `#/components/schemas/${n}` });
    const schemas: Record<string, unknown> = {
      A: {
        anyOf: [
          { type: 'object', properties: { c: ref('A') }, minProperties: 5 },
          { type: 'object', properties: { c: ref('A') }, maxProperties: 0 },
        ],
      },
      X: {
        anyOf: [...Array.from({ length: 199 }, (_, i) => ({ const: i + 1 })), { type: 'integer' }],
      },
      Copies: { allOf: Array.from({ length: 200 }, () => ({ items: ref('X') })) },
      Wide: {
        type: 'array',
        items: {
          anyOf: Array.from({ length: 20000 }, (_, i) => ({
            minimum: 2 * i + 1,
            maximum: 2 * i + 1,
          })),
        },
      },
      Unevaluated: {
        type: 'array',
        items: {
          anyOf: [
            {
              type: 'object',
              properties: Object.fromEntries(
                Array.from({ length: 40000 }, (_, i) => [`k${String(i)}`, true]),
              ),
            },
            { required: ['zz'] },
          ],
          unevaluatedProperties: false,
        },
      },
      D20: { type: 'integer' },
    };
    for (let i = 0; i < 20; i += 1)
      schemas[`D${String(i)}`] = { allOf: [ref(`D${String(i + 1)}`), ref(`D${String(i + 1)}`)] };
    for (let i = 0; i < 3000; i += 1) {
      schemas[`R${String(i)}`] =
        i % 999 === 998
          ? { type: 'object', properties: { next: ref(`R${String((i + 1) % 3000)}`) } }
          : { allOf: [ref(`R${String((i + 1) % 3000)}`)] };
    }
    const names = ['A', 'Copies', 'Wide', 'Unevaluated', 'D0', 'R0'];
    const paths = Object.fromEntries(
      names.map((n) => [`/${n}`, { get: { operationId: n, responses: { '200': json(ref(n)) } } }]),
    );
    const startedImport = performance.now();
    const s = imported(importOpenApi(spec({ paths, components: { schemas } })));
    expect(performance.now() - startedImport).toBeLessThan(4000);
    expect(s.operations.map((o) => o.id)).toEqual(names);

    let nestedC: unknown = {};
    for (let i = 0; i < 25; i += 1) nestedC = { c: nestedC };
    const bodies: Record<string, unknown> = {
      A: nestedC,
      Copies: Array.from({ length: 4000 }, () => 0),
      Wide: Array.from({ length: 10000 }, () => 0),
      Unevaluated: Array.from({ length: 400 }, () => ({ k1: 1 })),
      D0: 7,
      R0: { next: { next: { next: {} } } },
    };
    for (const o of s.operations) {
      const compiled = compileCheck(o.output_check);
      if (!compiled.ok) throw new Error(`${o.id}: ${compiled.reason}`);
      const started = performance.now();
      compiled.validate({ value: bodies[o.id] });
      expect([o.id, performance.now() - started < 100]).toEqual([o.id, true]);
    }
  });

  it('REQ-493: a schema that refers to itself twice gives a check of bounded size', () => {
    // Each level shares one check object, so the visit budget saw it once while the written-out
    // check repeated it at every place it appears and doubled per level (#466).
    const tree = {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string' },
        parent: { $ref: '#/components/schemas/Tree' },
        children: { type: 'array', items: { $ref: '#/components/schemas/Tree' } },
      },
    };
    const s = imported(importOpenApi(oneOp({ $ref: '#/components/schemas/Tree' }, { Tree: tree })));
    const check = op(s, 'getX').output_check;
    const written = JSON.stringify(check);
    expect((written.match(/"type"/g) ?? []).length).toBeLessThanOrEqual(
      OPENAPI_IMPORT_LIMITS.maxCheckNodes,
    );
    const compiled = compileCheck(check);
    if (!compiled.ok) throw new Error(compiled.reason);
    // Still sound and still useful: nested trees pass, a missing id near the top is caught.
    const leaf = { id: 'c', children: [] };
    expect(
      compiled.validate({
        value: { id: 'a', parent: leaf, children: [leaf, { id: 'b', children: [leaf] }] },
      }),
    ).toBe(true);
    expect(compiled.validate({ value: { children: [] } })).toBe(false);
    expect(compiled.validate({ value: { id: 'a', children: [{ children: [] }] } })).toBe(false);
  });

  it('REQ-493: a wide schema over the check budget keeps every top-level property checked', () => {
    const fields = (n: number) =>
      Object.fromEntries(
        Array.from({ length: n }, (_, i) => [`f${String(i)}`, { type: 'string' }]),
      );
    const defs = Object.fromEntries(
      Array.from({ length: 50 }, (_, i) => [
        `D${String(i)}`,
        { type: 'object', required: ['f0'], properties: fields(50) },
      ]),
    );
    const root = {
      type: 'object',
      properties: Object.fromEntries(
        Object.keys(defs).map((d) => [d.toLowerCase(), { $ref: `#/components/schemas/${d}` }]),
      ),
    };
    const check = op(imported(importOpenApi(oneOp(root, defs))), 'getX').output_check;
    const props = propertiesOf(check);
    expect(Object.keys(props)).toHaveLength(50);
    // 50 x 50 leaves don't fit, so each def is checked one level down: its type and required.
    for (const sub of Object.values(props))
      expect(sub).toEqual({ type: 'object', required: ['f0'] });
    const compiled = compileCheck(check);
    if (!compiled.ok) throw new Error(compiled.reason);
    expect(compiled.validate({ value: { d3: { f0: 'x', f1: 'y' } } })).toBe(true);
    expect(compiled.validate({ value: { d3: { f1: 'y' } } })).toBe(false);
  });

  it('REQ-493: a length cap never splits an emoji into a lone surrogate', () => {
    const wellFormed = (t: string) =>
      !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(t);
    const long = `${'a'.repeat(118)}\u{1F600}tail`;
    const desc = `${'b'.repeat(998)}\u{1F600}tail`;
    const text = spec(
      {
        info: { title: long, version: long },
        paths: {
          '/x': {
            get: { operationId: 'getX', summary: long, description: desc, responses: {} },
          },
        },
      },
      '3.1.0',
    );
    const result = imported(importOpenApi(text));
    const o = op(result, 'getX');
    for (const t of [result.title, result.version, o.name, o.description ?? '']) {
      expect(t.endsWith('…')).toBe(true);
      expect(wellFormed(t)).toBe(true);
    }
    expect(o.name).toBe(`${'a'.repeat(118)}…`);
    const refused = importOpenApi(
      JSON.stringify({ openapi: `x${'9'.repeat(118)}\u{1F600}`, paths: {} }),
    );
    expect(refused.ok ? '' : refused.message).toSatisfy(wellFormed);
  });
});
