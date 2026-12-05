import { createAjv } from '@relay/engine';
import {
  clip,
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
import {
  cycles,
  recursionProblem,
  refSites,
  schemaNodes,
  widthOf,
  type Width,
} from './recursion.js';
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
  /** `{ path, query, header, body }`, each present only when the operation takes it. */
  readonly params_schema: JsonObject;
  /** The first 2xx JSON response's schema; `{}` when there is none. */
  readonly output_schema: Json;
  /** Names in `defs` that the two schemas reach, directly or through other defs. */
  readonly defs: readonly string[];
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
  /** Subschemas a validator may visit for one value, refs expanded and recursion counted once. */
  readonly cost: number;
  readonly width: Width;
  readonly problem?: SchemaProblem;
}

interface Checked {
  readonly invalid: string | undefined;
  readonly cost: number;
  readonly width: number;
}

interface DefContext {
  readonly version: SpecVersion;
  readonly defName: (component: string) => string | undefined;
  readonly warn: (message: string) => void;
  readonly validSchema: (schema: Json) => string | undefined;
}

/** Normalizes components.schemas, refuses recursion a validator could repeat, and prices each def. */
function buildDefs(
  schemas: Readonly<Record<string, unknown>>,
  names: ReadonlyMap<string, string>,
  ctx: DefContext,
): Map<string, Def> {
  const normalized = new Map<string, { schema: Json; problem?: SchemaProblem }>();
  for (const [component, raw] of Object.entries(schemas)) {
    const safe = names.get(component);
    if (safe === undefined) continue;
    try {
      const refs = new Set<string>();
      normalized.set(safe, { schema: normalizeSchema(raw, { ...ctx, refs }) });
    } catch (err) {
      if (!(err instanceof SchemaProblem)) throw err;
      normalized.set(safe, { schema: false, problem: err });
    }
  }
  const graph = new Map(
    [...normalized].map(([n, d]): [string, string[]] => [n, refSites(d.schema)]),
  );
  const defs = new Map<string, Def>();
  // Components come out after every component they reach, so each cost below is already known.
  for (const component of cycles(graph)) {
    const members = new Set(component);
    const cyclic =
      component.length > 1 || component.some((n) => graph.get(n)?.includes(n) === true);
    const loop = cyclic
      ? recursionProblem(component, (n) => normalized.get(n)?.schema ?? false)
      : undefined;
    // With no same-value cycle (checked above), following same-value refs always ends; a ref
    // back into a member still being measured sits under a child keyword and adds nothing here.
    const widths = new Map<string, Width>();
    const measuring = new Set<string>();
    const widthFor = (n: string): Width | undefined => {
      if (!members.has(n)) return defs.get(n)?.width;
      const known = widths.get(n);
      if (known !== undefined) return known;
      if (measuring.has(n)) return undefined;
      if (measuring.size > MAX_WIDTH_CHAIN) return { here: CAP, max: CAP };
      measuring.add(n);
      const measured = widthOf(normalized.get(n)?.schema ?? false, widthFor);
      measuring.delete(n);
      widths.set(n, measured);
      return measured;
    };
    if (loop === undefined) for (const n of component) widthFor(n);
    // A cycle reaches every member from every member, so they share the widest one.
    const widest = [...widths.values()].reduce((m, w) => Math.max(m, w.max), 0);
    for (const name of component) {
      const entry = normalized.get(name);
      if (entry === undefined) continue;
      const sites = graph.get(name) ?? [];
      const cost = sites.reduce(
        (sum, n) => Math.min(sum + (members.has(n) ? 1 : (defs.get(n)?.cost ?? 0)), CAP),
        schemaNodes(entry.schema),
      );
      const invalid = entry.problem === undefined ? ctx.validSchema(entry.schema) : undefined;
      const problem =
        entry.problem ??
        (loop === undefined ? undefined : new SchemaProblem('schema_too_complex', loop)) ??
        (invalid === undefined
          ? undefined
          : new SchemaProblem('invalid_schema', `${name}: ${invalid}`));
      defs.set(name, {
        schema: entry.schema,
        refs: new Set(sites),
        cost,
        width: { here: widths.get(name)?.here ?? 0, max: widest },
        ...(problem === undefined ? {} : { problem }),
      });
    }
  }
  return defs;
}

// Costs stop growing here, well past any limit, so a long chain of doubling defs can't overflow.
const CAP = Number.MAX_SAFE_INTEGER / 4;
// Deeper same-value chains inside one cycle count as too wide rather than recurse further.
const MAX_WIDTH_CHAIN = 200;

function importDocument(doc: JsonObject): ImportedSpec {
  const { version, label: openapi } = specVersion(doc['openapi']);
  const warnings = new Set<string>();
  const warn = (message: string): void => {
    if (warnings.size < LIMITS.maxWarnings) warnings.add(message);
  };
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
  // Validity and cost per schema object, so a component shared by many operations is checked once.
  const checks = new WeakMap<object, Checked>();
  const check = (schema: Json): Checked => {
    const key = typeof schema === 'object' && schema !== null ? schema : undefined;
    const known = key === undefined ? undefined : checks.get(key);
    if (known !== undefined) return known;
    const result = {
      invalid: validSchema(schema),
      cost: Math.min(
        schemaNodes(schema) + refSites(schema).reduce((t, n) => t + (defs.get(n)?.cost ?? 0), 0),
        CAP,
      ),
      width: widthOf(schema, (n) => defs.get(n)?.width).max,
    };
    if (key !== undefined) checks.set(key, result);
    return result;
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
      const pieces = [...paramPieces(params), output];
      let cost = 4;
      let width = 0;
      for (const piece of pieces) {
        const checked = check(piece);
        if (checked.invalid !== undefined) {
          throw new SchemaProblem('invalid_schema', checked.invalid);
        }
        cost += checked.cost;
        width = Math.max(width, checked.width);
      }
      if (width > LIMITS.maxChecksPerValue) {
        throw new SchemaProblem(
          'schema_too_complex',
          `one value can be checked against over ${String(LIMITS.maxChecksPerValue)} subschemas`,
        );
      }
      if (cost > LIMITS.maxSchemaCost) {
        throw new SchemaProblem(
          'schema_too_complex',
          `its schemas expand to over ${String(LIMITS.maxSchemaCost)} subschemas`,
        );
      }
      const description = text(c.operation['description'], LIMITS.maxDescriptionLength);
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
        defs: [...reached].sort(),
      });
    } catch (err) {
      if (!(err instanceof SchemaProblem)) throw err;
      skipped.push({ operation: label, reason: err.code, message: err.message });
    }
  }
  for (const n of new Set(operations.flatMap((o) => o.defs))) spend(defs.get(n)?.schema ?? false);

  // Only defs some operation reaches are returned: a broken, unused one costs nothing.
  const used = new Set(operations.flatMap((o) => o.defs));
  const info = isObject(doc['info']) ? doc['info'] : {};
  return {
    openapi,
    title: text(info['title'], LIMITS.maxNameLength) ?? 'Untitled API',
    version: text(info['version'], LIMITS.maxNameLength) ?? '',
    servers: servers(doc['servers']),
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
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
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
