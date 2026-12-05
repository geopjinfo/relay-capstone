import { clip, isObject, type Json, type JsonObject } from './document.js';
import { OPENAPI_IMPORT_LIMITS as LIMITS } from './limits.js';
import { ImportRefusal, SchemaProblem } from './problems.js';

export type SpecVersion = '3.0' | '3.1';

export type Converted =
  { readonly schema: Json; readonly refs: readonly string[] } | { readonly problem: SchemaProblem };

export interface SchemaContext {
  readonly version: SpecVersion;
  /** The `$defs` name a components.schemas entry was given, or undefined when there is none. */
  readonly defName: (component: string) => string | undefined;
  /** Every `$defs` name this schema refers to directly. */
  readonly refs: Set<string>;
  readonly warn: (message: string) => void;
  /**
   * Results by the schema object they came from. A response or body component shared by many
   * operations is converted once, and every operation gets the same object back.
   */
  readonly cache?: Map<object, Converted>;
}

// JSON Schema 2020-12 keywords kept as they are. Anything else is dropped, so Ajv's strict mode
// never meets an OpenAPI-only keyword and a spec can't smuggle in one Relay doesn't vet.
const KEPT = new Set([
  'type',
  'enum',
  'const',
  'required',
  'minItems',
  'maxItems',
  'minContains',
  'maxContains',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'multipleOf',
  'minProperties',
  'maxProperties',
  'dependentRequired',
  'title',
  'description',
  'default',
  'examples',
  'readOnly',
  'writeOnly',
  'deprecated',
]);
const SUBSCHEMA = new Set([
  'additionalProperties',
  'items',
  'not',
  'contains',
  'propertyNames',
  'if',
  'then',
  'else',
  'unevaluatedProperties',
  'unevaluatedItems',
]);
const SUBSCHEMA_LIST = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const SUBSCHEMA_MAP = new Set(['properties', 'dependentSchemas']);
// OpenAPI annotations with no validation meaning, dropped without a warning.
const OPENAPI_ONLY = new Set(['discriminator', 'xml', 'externalDocs', 'example', 'nullable']);
// Formats whose check is linear: the engine's input_schema list (no `url`, which backtracks
// quadratically) plus OpenAPI's number and annotation formats.
const FORMATS = new Set([
  'date',
  'time',
  'date-time',
  'duration',
  'email',
  'hostname',
  'ipv4',
  'ipv6',
  'uri',
  'uuid',
  'byte',
  'int32',
  'int64',
  'float',
  'double',
  'password',
  'binary',
]);

/**
 * Turns an OpenAPI schema into a standalone JSON Schema 2020-12 subschema. 3.0's `nullable` and
 * boolean `exclusiveMinimum`/`exclusiveMaximum` become their 2020-12 forms, references to
 * `#/components/schemas/X` become `#/$defs/X` (kept as references, so a cycle stays finite), and
 * `pattern`/`patternProperties` are dropped: a spec's regex would run on every step input.
 */
export function normalizeSchema(node: unknown, ctx: SchemaContext, depth = 0): Json {
  if (depth === 0 && ctx.cache !== undefined && isObject(node)) {
    let hit = ctx.cache.get(node);
    if (hit === undefined) {
      const refs = new Set<string>();
      const fresh = { version: ctx.version, defName: ctx.defName, refs, warn: ctx.warn };
      try {
        hit = { schema: normalizeSchema(node, fresh), refs: [...refs] };
      } catch (err) {
        // Remembered too, or a broken shared component is converted again by every operation.
        if (!(err instanceof SchemaProblem)) throw err;
        hit = { problem: err };
      }
      ctx.cache.set(node, hit);
    }
    if ('problem' in hit) throw hit.problem;
    for (const r of hit.refs) ctx.refs.add(r);
    return hit.schema;
  }
  if (typeof node === 'boolean') return node;
  if (!isObject(node)) {
    throw new SchemaProblem('invalid_schema', `a schema must be an object, got ${clip(node)}`);
  }
  if (depth > LIMITS.maxSchemaDepth) {
    throw new ImportRefusal(
      'schema_too_deep',
      `a schema nests deeper than ${String(LIMITS.maxSchemaDepth)} levels`,
    );
  }
  const ref = node['$ref'];
  if (ref !== undefined) {
    const target: [string, Json] = ['$ref', `#/$defs/${refTarget(ref, ctx)}`];
    // 3.0 ignores a reference's siblings; 3.1 applies them alongside it.
    if (ctx.version === '3.0') {
      if (node['nullable'] === true)
        ctx.warn('ignored "nullable" beside a $ref, as OpenAPI 3.0 says');
      return { $ref: target[1] };
    }
    return Object.fromEntries<Json>([target, ...keywords(node, ctx, depth)]);
  }
  const out = Object.fromEntries<Json>(keywords(node, ctx, depth));
  if (node['nullable'] === true) {
    if (ctx.version === '3.0') return nullable(out);
    ctx.warn('dropped "nullable": OpenAPI 3.1 spells it as a "null" type');
  }
  return out;
}

function keywords(
  node: Readonly<Record<string, unknown>>,
  ctx: SchemaContext,
  depth: number,
): [string, Json][] {
  const out: [string, Json][] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === '$ref' || key.startsWith('x-') || OPENAPI_ONLY.has(key)) continue;
    if (key === 'pattern' || key === 'patternProperties') {
      ctx.warn(`dropped "${key}": regular expressions from a spec are not run`);
    } else if (key === 'uniqueItems') {
      // Ajv compares object items pairwise, so a long array costs n² deep compares.
      if (value === true) ctx.warn('dropped "uniqueItems": it is not checked');
    } else if (orphan(node, key)) {
      ctx.warn(`dropped "${key}": it means nothing on its own`);
    } else if (key === 'format') {
      if (typeof value === 'string' && FORMATS.has(value)) out.push([key, value]);
      else ctx.warn(`dropped format ${clip(value, 40)}: not one Relay checks`);
    } else if (key === 'enum') {
      if (!Array.isArray(value)) throw new SchemaProblem('invalid_schema', 'enum is not a list');
      if (value.length > LIMITS.maxEnumValues) {
        throw new ImportRefusal(
          'enum_too_large',
          `an enum has ${String(value.length)} values, over ${String(LIMITS.maxEnumValues)}`,
        );
      }
      // Ajv deep-compares each object or array value, so one check could cost the enum's size.
      if (value.some((v) => typeof v === 'object' && v !== null)) {
        ctx.warn('dropped an enum with object or array values: it is not checked');
      } else out.push([key, copyJson(value)]);
    } else if (key === 'const' && typeof value === 'object' && value !== null) {
      ctx.warn('dropped a const with an object or array value: it is not checked');
    } else if (key === 'exclusiveMinimum' || key === 'exclusiveMaximum') {
      exclusiveBound(node, key, value, out);
    } else if ((key === 'minimum' || key === 'maximum') && hasBooleanExclusive(node, key)) {
      continue;
    } else if (key === 'items' && Array.isArray(value)) {
      out.push(['prefixItems', value.map((s) => normalizeSchema(s, ctx, depth + 1))]);
    } else if (SUBSCHEMA.has(key)) {
      out.push([key, normalizeSchema(value, ctx, depth + 1)]);
    } else if (SUBSCHEMA_LIST.has(key)) {
      if (!Array.isArray(value)) throw new SchemaProblem('invalid_schema', `${key} is not a list`);
      out.push([key, value.map((s) => normalizeSchema(s, ctx, depth + 1))]);
    } else if (SUBSCHEMA_MAP.has(key)) {
      if (!isObject(value)) throw new SchemaProblem('invalid_schema', `${key} is not an object`);
      const entries = Object.entries(value).map(([name, s]): [string, Json] => [
        name,
        normalizeSchema(s, ctx, depth + 1),
      ]);
      out.push([key, Object.fromEntries<Json>(entries)]);
    } else if (KEPT.has(key)) {
      out.push([key, copyJson(value)]);
    } else {
      ctx.warn(`dropped keyword ${clip(key, 40)}: not part of the schema subset Relay imports`);
    }
  }
  return out;
}

// Ajv's strict mode refuses these without their partner; OpenAPI tools write them anyway.
const PARTNER: Readonly<Record<string, string>> = {
  then: 'if',
  else: 'if',
  minContains: 'contains',
  maxContains: 'contains',
};

function orphan(node: Readonly<Record<string, unknown>>, key: string): boolean {
  if (key === 'if') return node['then'] === undefined && node['else'] === undefined;
  const partner = PARTNER[key];
  return partner !== undefined && node[partner] === undefined;
}

/** 3.0 writes `minimum: 5, exclusiveMinimum: true`; 2020-12 writes `exclusiveMinimum: 5`. */
function exclusiveBound(
  node: Readonly<Record<string, unknown>>,
  key: 'exclusiveMinimum' | 'exclusiveMaximum',
  value: unknown,
  out: [string, Json][],
): void {
  if (typeof value === 'number') {
    out.push([key, value]);
    return;
  }
  if (typeof value !== 'boolean') throw new SchemaProblem('invalid_schema', `${key} is invalid`);
  const bound = node[key === 'exclusiveMinimum' ? 'minimum' : 'maximum'];
  if (typeof bound !== 'number') return;
  out.push([value ? key : key === 'exclusiveMinimum' ? 'minimum' : 'maximum', bound]);
}

function hasBooleanExclusive(
  node: Readonly<Record<string, unknown>>,
  key: 'minimum' | 'maximum',
): boolean {
  return typeof node[key === 'minimum' ? 'exclusiveMinimum' : 'exclusiveMaximum'] === 'boolean';
}

function nullable(schema: JsonObject): JsonObject {
  const type = schema['type'];
  if (typeof type === 'string') {
    const enumValues = schema['enum'];
    const values: readonly Json[] | undefined = Array.isArray(enumValues) ? enumValues : undefined;
    return {
      ...schema,
      type: [type, 'null'],
      ...(values !== undefined && !values.includes(null) ? { enum: [...values, null] } : {}),
    };
  }
  return { anyOf: [schema, { type: 'null' }] };
}

function refTarget(ref: unknown, ctx: SchemaContext): string {
  if (typeof ref !== 'string') throw new SchemaProblem('invalid_schema', '$ref is not a string');
  // Never fetched, so a schema that needs one makes the whole spec unusable.
  if (!ref.startsWith('#'))
    throw new ImportRefusal('remote_ref', `the spec has a non-local $ref: ${clip(ref)}`);
  const match = /^#\/components\/schemas\/([^/]+)$/.exec(ref);
  const encoded = match?.[1];
  if (encoded === undefined) {
    throw new SchemaProblem(
      'unsupported_ref',
      `only #/components/schemas/<name> references are supported, got ${clip(ref)}`,
    );
  }
  const name = decodePointerToken(encoded);
  const target = name === undefined ? undefined : ctx.defName(name);
  if (target === undefined) {
    throw new SchemaProblem('missing_ref', `${clip(ref)} names no schema in the spec`);
  }
  ctx.refs.add(target);
  return target;
}

export function decodePointerToken(token: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(token);
  } catch {
    return undefined;
  }
  return decoded.replaceAll('~1', '/').replaceAll('~0', '~');
}

/**
 * Copies a parsed value. Object.fromEntries defines keys as own data properties, so a
 * `__proto__` key stays a plain key instead of setting the prototype.
 */
export function copyJson(value: unknown): Json {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return value;
  if (Array.isArray(value)) return value.map(copyJson);
  if (isObject(value)) {
    return Object.fromEntries<Json>(
      Object.entries(value).map(([k, v]): [string, Json] => [k, copyJson(v)]),
    );
  }
  throw new SchemaProblem('invalid_schema', 'a schema value is not JSON');
}
