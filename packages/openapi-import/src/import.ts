import { createAjv } from '@relay/engine';
import {
  clip,
  cut,
  isJsonObject,
  isObject,
  readDocument,
  type Json,
  type JsonObject,
} from './document.js';
import { OPENAPI_IMPORT_LIMITS as LIMITS } from './limits.js';
import {
  ImportRefusal,
  SchemaProblem,
  type ImportRefusalCode,
  type SkipReason,
} from './problems.js';
import { checkSchema } from './check.js';
import { authSchemes, operationTags, securityAlternatives, type AuthScheme } from './auth.js';
import {
  decodePointerToken,
  normalizeSchema,
  type Converted,
  type SchemaContext,
  type SpecVersion,
} from './schema.js';

export const HTTP_METHODS = [
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

export interface ImportedOperation {
  /** Unique in the import: the operationId made safe, or `<method>_<path>`. */
  readonly id: string;
  /** What the builder shows: the summary, else the operationId, else `GET /path`. */
  readonly name: string;
  readonly description?: string;
  readonly method: HttpMethod;
  readonly path: string;
  /**
   * `{ path, query, header, body }`, each present only when the operation takes it. The full
   * schemas are for the builder and docs; they are never compiled against step values.
   */
  readonly params_schema: JsonObject;
  /** The first 2xx JSON response's schema; `{}` when there is none. */
  readonly output_schema: Json;
  /**
   * What a step checks at run time: the two schemas cut down to the engine's linear
   * input_schema grammar, refs inlined (D-1292). Compile with `compileCheck`.
   */
  readonly params_check: JsonObject;
  readonly output_check: JsonObject;
  /** Names in `defs` that the two schemas reach, directly or through other defs. */
  readonly defs: readonly string[];
  /** The spec's tags for the operation, for search in the builder (REQ-494). */
  readonly tags: readonly string[];
  /**
   * Security alternatives by scheme name; `[]` needs no auth, and null means it needs auth that
   * no kept scheme can carry (REQ-494).
   */
  readonly security: readonly (readonly string[])[] | null;
}

export interface SkippedOperation {
  readonly operation: string;
  readonly reason: SkipReason;
  readonly message: string;
}

export interface ImportedSpec {
  readonly openapi: string;
  readonly title: string;
  readonly version: string;
  readonly servers: readonly string[];
  /** components.securitySchemes mapped to connection types, by scheme name (REQ-494). */
  readonly auth_schemes: Readonly<Record<string, AuthScheme>>;
  /** components.schemas as 2020-12 schemas, shared by every operation that refers to them. */
  readonly defs: Readonly<Record<string, Json>>;
  readonly operations: readonly ImportedOperation[];
  readonly skipped: readonly SkippedOperation[];
  readonly warnings: readonly string[];
}

export type ImportResult =
  | { readonly ok: true; readonly spec: ImportedSpec }
  | { readonly ok: false; readonly code: ImportRefusalCode; readonly message: string };

/** One operation's schema with the defs it needs attached, ready for Ajv. */
export function standaloneSchema(
  schema: Json,
  defNames: readonly string[],
  defs: Readonly<Record<string, Json>>,
): Json {
  if (defNames.length === 0 || !isJsonObject(schema)) return schema;
  const own = Object.fromEntries(defNames.map((n): [string, Json] => [n, defs[n] ?? false]));
  return { ...schema, $defs: own };
}

/** Reads an OpenAPI 3.0 or 3.1 spec (JSON or YAML text) into typed operations (REQ-493). */
export function importOpenApi(text: string): ImportResult {
  try {
    return { ok: true, spec: importDocument(readDocument(text)) };
  } catch (err) {
    if (err instanceof ImportRefusal) return { ok: false, code: err.code, message: err.message };
    throw err;
  }
}

interface Def {
  readonly schema: Json;
  readonly refs: ReadonlySet<string>;
  readonly problem?: SchemaProblem;
}

interface DefContext {
  readonly version: SpecVersion;
  readonly defName: (component: string) => string | undefined;
  readonly warn: (message: string) => void;
  readonly validSchema: (schema: Json) => string | undefined;
}

/** Normalizes components.schemas; a def that fails stays, with its problem, for the ops using it. */
function buildDefs(
  schemas: Readonly<Record<string, unknown>>,
  names: ReadonlyMap<string, string>,
  ctx: DefContext,
): Map<string, Def> {
  const defs = new Map<string, Def>();
  for (const [component, raw] of Object.entries(schemas)) {
    const safe = names.get(component);
    if (safe === undefined) continue;
    const refs = new Set<string>();
    try {
      const schema = normalizeSchema(raw, { ...ctx, refs });
      const invalid = ctx.validSchema(schema);
      defs.set(safe, {
        schema,
        refs,
        ...(invalid === undefined
          ? {}
          : { problem: new SchemaProblem('invalid_schema', `${safe}: ${invalid}`) }),
      });
    } catch (err) {
      if (!(err instanceof SchemaProblem)) throw err;
      defs.set(safe, { schema: false, refs, problem: err });
    }
  }
  return defs;
}

function importDocument(doc: JsonObject): ImportedSpec {
  const { version, label: openapi } = specVersion(doc['openapi']);
  const warnings = new Set<string>();
  // One slot stays free for the spec-wide auth summary below, so schema warnings never hide it.
  const warn = (message: string): void => {
    if (warnings.size < LIMITS.maxWarnings - 1) warnings.add(message);
  };
  const unmetAuth: string[] = [];
  const components = isObject(doc['components']) ? doc['components'] : {};
  const schemas = isObject(components['schemas']) ? components['schemas'] : {};
  const names = defNames(Object.keys(schemas));
  const defName = (component: string): string | undefined => names.get(component);
  const ajv = createAjv();
  const validSchema = (schema: Json): string | undefined => {
    if (typeof schema === 'boolean') return undefined;
    if (!isObject(schema)) return 'a schema must be an object or a boolean';
    return ajv.validateSchema(schema) === true ? undefined : ajv.errorsText(ajv.errors);
  };

  const defs = buildDefs(schemas, names, { version, defName, warn, validSchema });
  const schemes = authSchemes(components);
  // Worked out once: operations without their own list all share it.
  const specSecurity = securityAlternatives(doc['security'], schemes);

  const paths = isObject(doc['paths']) ? doc['paths'] : {};
  const { candidates, skipped } = collectOperations(paths);
  if (candidates.length + skipped.length === 0) {
    throw new ImportRefusal('no_operations', 'the spec has no operations');
  }
  if (candidates.length > LIMITS.maxOperations) {
    throw new ImportRefusal(
      'too_many_operations',
      `the spec has ${String(candidates.length)} operations, over ${String(LIMITS.maxOperations)}`,
    );
  }

  const operations: ImportedOperation[] = [];
  const ids = new Set<string>();
  const cache = new Map<object, Converted>();
  // Validity per schema object, so a component shared by many operations is checked once.
  const validity = new WeakMap<object, string | false>();
  const invalidOf = (schema: Json): string | undefined => {
    if (typeof schema !== 'object' || schema === null) return validSchema(schema);
    let known = validity.get(schema);
    if (known === undefined) {
      known = validSchema(schema) ?? false;
      validity.set(schema, known);
    }
    return known === false ? undefined : known;
  };
  const defSchemas = Object.fromEntries([...defs].map(([n, d]): [string, Json] => [n, d.schema]));
  const checks = new Map<string, JsonObject>();
  const outputChecks = new WeakMap<object, JsonObject>();
  const outputCheck = (schema: Json): JsonObject => {
    if (typeof schema !== 'object' || schema === null) {
      return checkSchema(schema, defSchemas, checks);
    }
    let known = outputChecks.get(schema);
    if (known === undefined) {
      known = checkSchema(schema, defSchemas, checks);
      outputChecks.set(schema, known);
    }
    return known;
  };
  // Each operation gets its own copy of an inline schema it shares through components.responses
  // and the like, so the total is capped, not just the input.
  let budget = LIMITS.maxOutputBytes;
  const sizes = new WeakMap<object, number>();
  const spend = (value: Json): void => {
    budget -= outputBytes(value, sizes);
    if (budget < 0) {
      throw new ImportRefusal(
        'output_too_large',
        `the imported steps come to over ${String(LIMITS.maxOutputBytes)} bytes`,
      );
    }
  };
  budget -= Buffer.byteLength(JSON.stringify(schemes));
  for (const c of candidates) {
    const label = `${c.method.toUpperCase()} ${c.path}`;
    const ctx: SchemaContext = { version, defName, refs: new Set(), warn, cache };
    try {
      const params = paramsSchema(doc, c, ctx);
      const output = outputSchema(doc, c.operation, ctx);
      spend(params);
      spend(output);
      const reached = closure(new Set(ctx.refs), defs);
      for (const n of reached) {
        const problem = defs.get(n)?.problem;
        if (problem !== undefined) throw problem;
      }
      // The params wrapper is built here and always valid; its pieces may be shared objects.
      for (const piece of [...paramPieces(params), output]) {
        const invalid = invalidOf(piece);
        if (invalid !== undefined) throw new SchemaProblem('invalid_schema', invalid);
      }
      const paramsCheck = checkSchema(params, defSchemas, checks);
      const outCheck = outputCheck(output);
      spend(paramsCheck);
      spend(outCheck);
      const description = text(c.operation['description'], LIMITS.maxDescriptionLength);
      const tags = operationTags(c.operation['tags']);
      const own = c.operation['security'];
      const security = Array.isArray(own) ? securityAlternatives(own, schemes) : specSecurity;
      if (security === null) unmetAuth.push(label);
      spend(tags);
      spend(security);
      operations.push({
        id: uniqueId(operationId(c), ids),
        name:
          text(c.operation['summary'], LIMITS.maxNameLength) ??
          text(c.operation['operationId'], LIMITS.maxNameLength) ??
          label,
        ...(description === undefined ? {} : { description }),
        method: c.method,
        path: c.path,
        params_schema: params,
        output_schema: output,
        params_check: paramsCheck,
        output_check: outCheck,
        defs: [...reached].sort(),
        tags,
        security,
      });
    } catch (err) {
      if (!(err instanceof SchemaProblem)) throw err;
      skipped.push({ operation: label, reason: err.code, message: err.message });
    }
  }
  for (const n of new Set(operations.flatMap((o) => o.defs))) spend(defs.get(n)?.schema ?? false);
  // Once per spec: a spec whose only scheme is unsupported would otherwise fill every slot.
  const [firstUnmet] = unmetAuth;
  if (firstUnmet !== undefined) {
    const others = unmetAuth.length - 1;
    warnings.add(
      others === 0
        ? `${firstUnmet} needs auth no supported scheme can carry`
        : `${firstUnmet} and ${String(others)} other operation${others === 1 ? '' : 's'} need auth no supported scheme can carry`,
    );
  }

  // Only defs some operation reaches are returned: a broken, unused one costs nothing.
  const used = new Set(operations.flatMap((o) => o.defs));
  const info = isObject(doc['info']) ? doc['info'] : {};
  return {
    openapi,
    title: text(info['title'], LIMITS.maxNameLength) ?? 'Untitled API',
    version: text(info['version'], LIMITS.maxNameLength) ?? '',
    servers: servers(doc['servers']),
    auth_schemes: schemes,
    defs: Object.fromEntries(
      [...defs].filter(([n]) => used.has(n)).map(([n, d]): [string, Json] => [n, d.schema]),
    ),
    operations,
    skipped,
    warnings: [...warnings],
  };
}

function specVersion(value: Json | undefined): { version: SpecVersion; label: string } {
  if (typeof value === 'string') {
    if (/^3\.0\.\d+$/.test(value)) return { version: '3.0', label: value };
    if (/^3\.1\.\d+$/.test(value)) return { version: '3.1', label: value };
  }
  throw new ImportRefusal(
    'unsupported_version',
    `only OpenAPI 3.0 and 3.1 are supported, got ${clip(value ?? 'no openapi field')}`,
  );
}

/** Gives each component a `$defs` key a $ref can name without escaping. */
function defNames(components: readonly string[]): Map<string, string> {
  if (components.length > LIMITS.maxComponentSchemas) {
    throw new ImportRefusal(
      'too_many_schemas',
      `the spec has ${String(components.length)} schemas, over ${String(LIMITS.maxComponentSchemas)}`,
    );
  }
  const taken = new Set<string>();
  const out = new Map<string, string>();
  for (const name of components) {
    const base = name.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 100) || 'schema';
    out.set(name, uniqueId(base, taken));
  }
  return out;
}

function closure(start: ReadonlySet<string>, defs: ReadonlyMap<string, Def>): Set<string> {
  const seen = new Set<string>();
  const stack = [...start];
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    if (seen.has(n)) continue;
    seen.add(n);
    for (const next of defs.get(n)?.refs ?? []) stack.push(next);
  }
  return seen;
}

interface Candidate {
  readonly method: HttpMethod;
  readonly path: string;
  readonly operation: Readonly<Record<string, unknown>>;
  readonly shared: readonly unknown[];
}

function collectOperations(paths: Readonly<Record<string, unknown>>): {
  candidates: Candidate[];
  skipped: SkippedOperation[];
} {
  const out: Candidate[] = [];
  const skipped: SkippedOperation[] = [];
  for (const [path, item] of Object.entries(paths)) {
    if (!isObject(item) || !path.startsWith('/')) continue;
    const ref = item['$ref'];
    if (ref !== undefined) {
      if (typeof ref === 'string' && !ref.startsWith('#')) {
        throw new ImportRefusal('remote_ref', `the spec has a non-local $ref: ${clip(ref)}`);
      }
      skipped.push({
        operation: path,
        reason: 'unsupported_ref',
        message: 'path items given by reference are not supported',
      });
      continue;
    }
    const listed = item['parameters'];
    const shared: readonly unknown[] = Array.isArray(listed) ? listed : [];
    for (const method of HTTP_METHODS) {
      const operation = item[method];
      if (isObject(operation)) out.push({ method, path, operation, shared });
    }
  }
  return { candidates: out, skipped };
}

type ComponentKind = 'parameters' | 'requestBodies' | 'responses';

/** Follows `#/components/<kind>/<name>` references to the object they name. */
function resolve(
  doc: JsonObject,
  kind: ComponentKind,
  value: unknown,
): Readonly<Record<string, unknown>> {
  let current = value;
  for (let hop = 0; hop <= LIMITS.maxRefHops; hop += 1) {
    if (!isObject(current))
      throw new SchemaProblem('invalid_operation', `a ${kind} entry is not an object`);
    const ref = current['$ref'];
    if (ref === undefined) return current;
    const prefix = `#/components/${kind}/`;
    if (typeof ref === 'string' && !ref.startsWith('#')) {
      throw new ImportRefusal('remote_ref', `the spec has a non-local $ref: ${clip(ref)}`);
    }
    if (
      typeof ref !== 'string' ||
      !ref.startsWith(prefix) ||
      ref.slice(prefix.length).includes('/')
    ) {
      throw new SchemaProblem(
        'unsupported_ref',
        `only ${prefix}<name> is supported here, got ${clip(ref)}`,
      );
    }
    const name = decodePointerToken(ref.slice(prefix.length));
    const components = isObject(doc['components']) ? doc['components'] : {};
    const table = components[kind];
    current =
      name !== undefined && isObject(table) && Object.hasOwn(table, name) ? table[name] : undefined;
    if (current === undefined)
      throw new SchemaProblem('missing_ref', `${clip(ref)} names nothing in the spec`);
  }
  throw new SchemaProblem(
    'unsupported_ref',
    `more than ${String(LIMITS.maxRefHops)} reference hops`,
  );
}

const JSON_MEDIA = /^application\/(?:[\w.-]+\+)?json\s*(?:;|$)/i;

/** The schema of the first JSON media type, or undefined when the content has none. */
function jsonContent(content: unknown): { found: boolean; schema?: unknown; other: boolean } {
  if (!isObject(content)) return { found: false, other: false };
  for (const [media, entry] of Object.entries(content)) {
    if (JSON_MEDIA.test(media)) {
      return { found: true, schema: isObject(entry) ? entry['schema'] : undefined, other: false };
    }
  }
  return { found: false, other: Object.keys(content).length > 0 };
}

// OpenAPI says these header parameters are ignored: the request sets them itself.
const IGNORED_HEADERS = new Set(['accept', 'content-type', 'authorization']);

interface Group {
  readonly properties: Map<string, Json>;
  readonly required: Set<string>;
}

function paramsSchema(doc: JsonObject, c: Candidate, ctx: SchemaContext): JsonObject {
  const listed = c.operation['parameters'];
  const own: readonly unknown[] = Array.isArray(listed) ? listed : [];
  // An operation's parameter replaces a path-level one with the same name and location.
  const byKey = new Map<string, Readonly<Record<string, unknown>>>();
  for (const raw of [...c.shared, ...own]) {
    const p = resolve(doc, 'parameters', raw);
    const name = p['name'];
    const where = p['in'];
    if (typeof name !== 'string' || typeof where !== 'string') {
      throw new SchemaProblem('invalid_operation', 'a parameter has no name or location');
    }
    const key = where === 'header' ? name.toLowerCase() : name;
    byKey.set(`${where}:${key}`, p);
  }
  const groups = new Map<string, Group>();
  for (const [key, p] of byKey) {
    const where = String(p['in']);
    const name = key.slice(where.length + 1);
    if (where === 'cookie') {
      ctx.warn('dropped cookie parameters: steps send path, query, header and body only');
      continue;
    }
    if (where === 'header' && IGNORED_HEADERS.has(name)) continue;
    if (where !== 'path' && where !== 'query' && where !== 'header') {
      throw new SchemaProblem(
        'invalid_operation',
        `parameter ${clip(name, 40)} is in ${clip(where, 20)}`,
      );
    }
    const group = groups.get(where) ?? { properties: new Map(), required: new Set() };
    groups.set(where, group);
    const fromContent = jsonContent(p['content']);
    const schema = p['schema'] ?? (fromContent.found ? fromContent.schema : undefined);
    group.properties.set(name, schema === undefined ? {} : normalizeSchema(schema, ctx));
    if (where === 'path' || p['required'] === true) group.required.add(name);
  }
  const properties: [string, Json][] = [];
  const required: string[] = [];
  for (const where of ['path', 'query', 'header']) {
    const g = groups.get(where);
    if (g === undefined) continue;
    properties.push([where, object(Object.fromEntries<Json>(g.properties), [...g.required])]);
    if (g.required.size > 0) required.push(where);
  }
  const body = c.operation['requestBody'];
  if (body !== undefined) {
    const rb = resolve(doc, 'requestBodies', body);
    const json = jsonContent(rb['content']);
    if (json.found) {
      properties.push(['body', json.schema === undefined ? {} : normalizeSchema(json.schema, ctx)]);
      if (rb['required'] === true) required.push('body');
    } else if (rb['required'] === true) {
      throw new SchemaProblem('unsupported_body', 'the request body is required and is not JSON');
    } else if (json.other) {
      ctx.warn('dropped optional request bodies that are not JSON');
    }
  }
  return object(Object.fromEntries<Json>(properties), required);
}

function object(properties: JsonObject, required: readonly string[]): JsonObject {
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
  };
}

function outputSchema(
  doc: JsonObject,
  operation: Readonly<Record<string, unknown>>,
  ctx: SchemaContext,
): Json {
  const responses = operation['responses'];
  if (!isObject(responses)) return {};
  const codes = Object.keys(responses)
    .filter((code) => /^2(\d\d|XX)$/i.test(code))
    .sort((a, b) => a.toUpperCase().localeCompare(b.toUpperCase()));
  for (const code of codes) {
    const json = jsonContent(resolve(doc, 'responses', responses[code])['content']);
    if (json.found) return json.schema === undefined ? {} : normalizeSchema(json.schema, ctx);
  }
  return {};
}

function operationId(c: Candidate): string {
  const given = c.operation['operationId'];
  const base =
    typeof given === 'string' && given.trim() !== ''
      ? given
      : `${c.method}${c.path.replace(/[{}]/g, '')}`;
  return (
    base
      .replace(/[^A-Za-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 100) || c.method
  );
}

function uniqueId(base: string, taken: Set<string>): string {
  let id = base;
  for (let n = 2; taken.has(id); n += 1) id = `${base}_${String(n)}`;
  taken.add(id);
  return id;
}

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().replace(/\s+/g, ' ');
  if (trimmed === '') return undefined;
  return trimmed.length > max ? `${cut(trimmed, max - 1)}…` : trimmed;
}

function servers(value: Json | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((s) => (isObject(s) && typeof s['url'] === 'string' ? s['url'].trim() : undefined))
    .filter((url): url is string => url !== undefined && url !== '' && url.length <= 2048)
    .slice(0, 20);
}

/**
 * Compact JSON size, remembered per object: operations that share a converted component share
 * its object, so counting it again costs nothing while it still counts toward the cap.
 */
function outputBytes(value: Json, sizes: WeakMap<object, number>): number {
  if (value === null || typeof value !== 'object') return Buffer.byteLength(JSON.stringify(value));
  const known = sizes.get(value);
  if (known !== undefined) return known;
  let total = 2;
  if (isJsonArray(value)) {
    total += Math.max(value.length - 1, 0);
    for (const item of value) total += outputBytes(item, sizes);
  } else {
    const entries = Object.entries(value);
    total += Math.max(entries.length - 1, 0);
    for (const [key, item] of entries) {
      total += Buffer.byteLength(JSON.stringify(key)) + 1 + outputBytes(item, sizes);
    }
  }
  sizes.set(value, total);
  return total;
}

function isJsonArray(value: Json): value is readonly Json[] {
  return Array.isArray(value);
}

/** The parameter and body schemas inside a params wrapper that paramsSchema built. */
function paramPieces(params: JsonObject): Json[] {
  const groups = params['properties'];
  if (!isJsonObject(groups)) return [];
  const out: Json[] = [];
  for (const [name, group] of Object.entries(groups)) {
    const members = isJsonObject(group) ? group['properties'] : undefined;
    if (name === 'body' || !isJsonObject(members)) out.push(group);
    else for (const member of Object.values(members)) out.push(member);
  }
  return out;
}
