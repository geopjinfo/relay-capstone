import { readFileSync } from 'node:fs';
import { createAjv } from '@relay/engine';
import { describe, expect, it } from 'vitest';
import {
  compileCheck,
  importOpenApi,
  OPENAPI_IMPORT_LIMITS,
  standaloneSchema,
  type ImportedOperation,
  type ImportedSpec,
  type ImportResult,
  type Json,
} from '../../src/index.js';

// REQ-496: the offline half of the importer corpus. Real vendor specs are too large to keep in
// the repo; `pnpm eval:openapi` fetches them at pinned commits (examples/openapi-corpus).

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
  const full = standaloneSchema(
    which === 'params' ? o.params_schema : o.output_schema,
    o.defs,
    spec.defs,
  );
  if (
    typeof full !== 'boolean' &&
    (typeof full !== 'object' || full === null || Array.isArray(full))
  )
    throw new Error('not a schema');
  return createAjv().compile(full);
}

function spec(extra: Record<string, unknown>): string {
  return JSON.stringify({
    openapi: '3.0.3',
    info: { title: 'T', version: '1' },
    paths: {},
    ...extra,
  });
}

function getX(schema: unknown, schemas: Record<string, unknown> = {}): string {
  return spec({
    paths: {
      '/x': {
        get: {
          operationId: 'getX',
          responses: {
            '200': { description: 'ok', content: { 'application/json': { schema } } },
          },
        },
      },
    },
    components: { schemas },
  });
}

function opsSpec(count: number): string {
  const paths = Object.fromEntries(
    Array.from({ length: count }, (_, i) => [`/p${String(i)}`, { get: { responses: {} } }]),
  );
  return spec({ paths });
}

function nest(depth: number): Json {
  let schema: Json = { type: 'string' };
  for (let i = 0; i < depth; i += 1) schema = { type: 'array', items: schema };
  return schema;
}

const laughs = [
  'openapi: 3.1.0',
  'a: &a ["lol","lol","lol","lol","lol","lol","lol","lol","lol"]',
  'b: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a]',
  'c: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b]',
  'd: &d [*c,*c,*c,*c,*c,*c,*c,*c,*c]',
  'e: &e [*d,*d,*d,*d,*d,*d,*d,*d,*d]',
  'f: &f [*e,*e,*e,*e,*e,*e,*e,*e,*e]',
  'g: &g [*f,*f,*f,*f,*f,*f,*f,*f,*f]',
].join('\n');

const aliasChunk = 'y'.repeat(Math.ceil(OPENAPI_IMPORT_LIMITS.maxBytes / 90));
const aliasBomb = [
  'openapi: 3.1.0',
  `x-big: &big "${aliasChunk}"`,
  'x-copies:',
  ...Array.from({ length: 95 }, () => '  - *big'),
  'paths: {}',
].join('\n');

/** Every shared component copied into 2,000 operations: small text, huge output. */
function fanOut(): string {
  const props = Object.fromEntries(
    Array.from({ length: 4000 }, (_, i) => [`p${String(i)}`, { type: 'string' }]),
  );
  const paths = Object.fromEntries(
    Array.from({ length: 2000 }, (_, i) => [
      `/p${String(i)}`,
      { get: { responses: { '200': { $ref: '#/components/responses/Big' } } } },
    ]),
  );
  return spec({
    paths,
    components: {
      responses: {
        Big: {
          description: 'big',
          content: { 'application/json': { schema: { type: 'object', properties: props } } },
        },
      },
    },
  });
}

/** Malicious or oversized specs, each with the refusal it must end in. */
const MALICIOUS: readonly (readonly [string, () => string, string])[] = [
  ['remote https $ref', () => getX({ $ref: 'https://evil.example.com/s.json' }), 'remote_ref'],
  ['relative file $ref', () => getX({ $ref: 'other.yaml#/components/schemas/A' }), 'remote_ref'],
  ['protocol-relative $ref', () => getX({ $ref: '//169.254.169.254/latest' }), 'remote_ref'],
  [
    'path item $ref to a file',
    () => spec({ paths: { '/x': { $ref: 'paths.yaml#/x' } } }),
    'remote_ref',
  ],
  ['billion-laughs YAML', () => laughs, 'invalid_document'],
  ['YAML aliases expanding past the size cap', () => aliasBomb, 'too_large'],
  ['self-referencing YAML alias', () => 'openapi: 3.1.0\nloop: &l [*l]\n', 'too_deep'],
  [
    'YAML over its own cap',
    () => `openapi: 3.1.0\nx: "${'z'.repeat(OPENAPI_IMPORT_LIMITS.maxYamlBytes)}"\n`,
    'too_large',
  ],
  [
    'JSON over the size cap',
    () => spec({ info: { title: 'x'.repeat(OPENAPI_IMPORT_LIMITS.maxBytes), version: '1' } }),
    'too_large',
  ],
  [
    'huge enum',
    () =>
      getX({ enum: Array.from({ length: OPENAPI_IMPORT_LIMITS.maxEnumValues + 1 }, (_, i) => i) }),
    'enum_too_large',
  ],
  [
    'schema nested past its cap',
    () => getX(nest(OPENAPI_IMPORT_LIMITS.maxSchemaDepth + 5)),
    'schema_too_deep',
  ],
  [
    'document nested past its cap',
    () => `{"openapi":"3.0.0","x":${'['.repeat(200)}${']'.repeat(200)}}`,
    'too_deep',
  ],
  [
    'too many operations',
    () => opsSpec(OPENAPI_IMPORT_LIMITS.maxOperations + 1),
    'too_many_operations',
  ],
  [
    'too many component schemas',
    () =>
      getX(
        { type: 'string' },
        Object.fromEntries(
          Array.from({ length: OPENAPI_IMPORT_LIMITS.maxComponentSchemas + 1 }, (_, i) => [
            `S${String(i)}`,
            { type: 'string' },
          ]),
        ),
      ),
    'too_many_schemas',
  ],
  ['shared components copied past the output cap', fanOut, 'output_too_large'],
  ['Swagger 2.0', () => JSON.stringify({ swagger: '2.0', paths: {} }), 'unsupported_version'],
];

describe('OpenAPI importer corpus', () => {
  it('REQ-496: Petstore 3.0 and 3.1 and a spec with cycles, allOf and oneOf import with nothing skipped and every step compiled', () => {
    for (const name of ['pets-3.0.json', 'pets-3.1.yaml', 'shapes-3.1.yaml']) {
      const s = imported(importOpenApi(fixture(name)));
      expect([name, s.skipped]).toEqual([name, []]);
      expect(s.operations.length).toBeGreaterThan(0);
      for (const o of s.operations) {
        for (const which of ['params', 'output'] as const) {
          expect(compileCheck(which === 'params' ? o.params_check : o.output_check).ok).toBe(true);
          expect(() => validator(s, o, which)).not.toThrow();
        }
      }
    }
  });

  it('REQ-496: cyclic schemas stay references and validate nested values', () => {
    const s = imported(importOpenApi(fixture('shapes-3.1.yaml')));
    expect(op(s, 'getFolder').output_schema).toEqual({ $ref: '#/$defs/Folder' });
    const folder = validator(s, op(s, 'getFolder'), 'output');
    const leaf = { id: 'c', name: 'leaf', parent: null, children: [] };
    expect(
      folder({ id: 'a', name: 'root', children: [{ id: 'b', name: 'mid', children: [leaf] }] }),
    ).toBe(true);
    expect(folder({ id: 'a', name: 'root', children: [{ id: 'b', children: [] }] })).toBe(false);
    const person = validator(s, op(s, 'getPerson'), 'output');
    expect(person({ id: 1, team: { lead: { id: 2 }, members: [{ id: 3, team: {} }] } })).toBe(true);
    expect(person({ id: 1, team: { members: [{ team: {} }] } })).toBe(false);
  });

  it('REQ-496: oneOf over allOf branches accepts each branch and refuses a value missing its own field', () => {
    const s = imported(importOpenApi(fixture('shapes-3.1.yaml')));
    const create = validator(s, op(s, 'createShape'), 'params');
    expect(create({ body: { kind: 'circle', radius: 2 } })).toBe(true);
    expect(create({ body: { kind: 'square', side: 3, label: null } })).toBe(true);
    expect(create({ body: { kind: 'square' } })).toBe(false);
    expect(create({ body: { kind: 'circle', radius: 0 } })).toBe(false);
    const stored = validator(s, op(s, 'createShape'), 'output');
    expect(stored({ id: 's1', kind: 'circle', radius: 1 })).toBe(true);
    expect(stored({ kind: 'circle', radius: 1 })).toBe(false);
    const search = validator(s, op(s, 'search'), 'output');
    expect(search([{ id: 'f', name: 'n' }, { id: 4 }, null])).toBe(true);
  });

  it('REQ-496: every malicious spec in the corpus is refused with its own code, each in under 3 s', () => {
    for (const [label, build, code] of MALICIOUS) {
      const text = build();
      const started = performance.now();
      const result = importOpenApi(text);
      const ms = performance.now() - started;
      expect([label, result.ok ? 'imported' : result.code]).toEqual([label, code]);
      expect(ms, label).toBeLessThan(3000);
    }
  }, 30_000);

  it('REQ-496: a JSON spec just under the size cap with 2,000 operations imports, within its output cap', () => {
    const properties = Object.fromEntries(
      Array.from({ length: 14 }, (_, p) => [
        `field_${String(p)}`,
        { type: 'string', maxLength: 80, description: 'd'.repeat(120) },
      ]),
    );
    const schema = { type: 'object', properties };
    const paths = Object.fromEntries(
      Array.from({ length: OPENAPI_IMPORT_LIMITS.maxOperations }, (_, i) => [
        `/things/${String(i)}`,
        {
          post: {
            operationId: `make_${String(i)}`,
            description: 'x'.repeat(900),
            requestBody: { content: { 'application/json': { schema } } },
            responses: {
              '200': { description: 'ok', content: { 'application/json': { schema } } },
            },
          },
        },
      ]),
    );
    const text = JSON.stringify(
      { openapi: '3.1.0', info: { title: 'Big', version: '1' }, paths },
      null,
      1,
    );
    const bytes = Buffer.byteLength(text);
    expect(bytes).toBeGreaterThan(OPENAPI_IMPORT_LIMITS.maxBytes * 0.9);
    expect(bytes).toBeLessThanOrEqual(OPENAPI_IMPORT_LIMITS.maxBytes);
    const s = imported(importOpenApi(text));
    expect(s.operations).toHaveLength(OPENAPI_IMPORT_LIMITS.maxOperations);
    expect(s.skipped).toEqual([]);
  }, 30_000);
});
