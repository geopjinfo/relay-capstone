import { createHash } from 'node:crypto';

// The production document's shared schemas (REQ-085, D-2626): swagger inlines every schema at every
// use, so each repeated one moves to `components.schemas` once and its uses become `$ref`s.

type Json = Record<string, unknown>;

const isRecord = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isList = (v: unknown): v is unknown[] => Array.isArray(v);
const rec = (v: unknown): Json => (isRecord(v) ? v : {});

/** A schema repeated at this size or above becomes a component; a smaller one stays inline. */
export const SHARE_MIN_BYTES = 200;
const REF_PREFIX = '#/components/schemas/';

const SCHEMA_MAPS = ['properties', 'patternProperties', '$defs', 'dependentSchemas'] as const;
const SCHEMA_LISTS = ['anyOf', 'oneOf', 'allOf', 'prefixItems'] as const;
const SCHEMA_ONE = [
  'items',
  'additionalProperties',
  'not',
  'if',
  'then',
  'else',
  'contains',
  'propertyNames',
  'unevaluatedProperties',
  'unevaluatedItems',
] as const;

/** Replaces each direct subschema of `schema` with what `visit` returns for it. */
function eachSubschema(schema: Json, visit: (child: Json) => Json): void {
  for (const key of SCHEMA_MAPS) {
    const map = schema[key];
    if (!isRecord(map)) continue;
    for (const [name, child] of Object.entries(map)) if (isRecord(child)) map[name] = visit(child);
  }
  for (const key of SCHEMA_LISTS) {
    const list = schema[key];
    if (!isList(list)) continue;
    list.forEach((child, i) => {
      if (isRecord(child)) list[i] = visit(child);
    });
  }
  for (const key of SCHEMA_ONE) {
    const child = schema[key];
    if (isRecord(child)) schema[key] = visit(child);
  }
}

const mediaTypes = (holder: unknown): Json[] =>
  Object.values(rec(rec(holder)['content'])).filter(isRecord);

/** Replaces each operation's parameter, body, response and header schema with `visit`'s answer. */
function eachRootSchema(doc: Json, visit: (schema: Json) => Json): void {
  const holders: Json[] = [];
  for (const item of Object.values(rec(doc['paths']))) {
    for (const op of Object.values(rec(item))) {
      if (!isRecord(op)) continue;
      const params = op['parameters'];
      if (isList(params)) holders.push(...params.filter(isRecord));
      holders.push(...mediaTypes(op['requestBody']));
      for (const response of Object.values(rec(op['responses']))) {
        holders.push(...mediaTypes(response));
        holders.push(...Object.values(rec(rec(response)['headers'])).filter(isRecord));
      }
    }
  }
  for (const holder of holders) {
    const schema = holder['schema'];
    if (isRecord(schema)) holder['schema'] = visit(schema);
  }
}

/** JSON with sorted keys, so two schemas that differ only in key order count as one. */
function canonical(v: unknown): string {
  if (isList(v)) return `[${v.map(canonical).join(',')}]`;
  if (!isRecord(v)) return JSON.stringify(v);
  const keys = Object.keys(v).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
}

const isErrorCodeEnum = (s: Json): boolean =>
  isList(s['enum']) && s['enum'].includes('internal_error');
const isErrorBody = (s: Json): boolean =>
  isErrorCodeEnum(rec(rec(rec(rec(rec(s['properties'])['error'])['properties'])['code'])));

/**
 * `doc` with every schema used twice or more and at least SHARE_MIN_BYTES long, and always the
 * error body and the error-code enum, moved to `components.schemas`. A shared schema's name comes
 * from its content alone, so a route added or removed elsewhere renames nothing.
 */
export function shareComponents(input: Json): Json {
  // A JSON copy, not structuredClone: the walk below must not meet one object in two places.
  const doc = rec(JSON.parse(JSON.stringify(input)));
  const hashes = new WeakMap<Json, string>();
  const firstSeen = new Map<string, Json>();
  const hash = (s: Json): string => {
    let h = hashes.get(s);
    if (h === undefined) {
      h = createHash('sha256').update(canonical(s)).digest('hex');
      hashes.set(s, h);
    }
    if (!firstSeen.has(h)) firstSeen.set(h, s);
    return h;
  };
  /** How often each schema is written out once every schema in `shared` is written once. */
  const uses = (shared: ReadonlySet<string>): Map<string, number> => {
    const counts = new Map<string, number>();
    const entered = new Set<string>();
    const visit = (s: Json): Json => {
      const h = hash(s);
      counts.set(h, (counts.get(h) ?? 0) + 1);
      if (shared.has(h)) {
        if (entered.has(h)) return s;
        entered.add(h);
      }
      eachSubschema(s, visit);
      return s;
    };
    eachRootSchema(doc, visit);
    return counts;
  };

  const pinned = new Map<string, string>();
  const all = uses(new Set());
  for (const [h, s] of firstSeen) {
    const name = isErrorBody(s) ? 'ApiError' : isErrorCodeEnum(s) ? 'ApiErrorCode' : undefined;
    if (name === undefined) continue;
    if ([...pinned.values()].includes(name)) throw new Error(`OpenAPI: two different ${name}s`);
    pinned.set(h, name);
  }
  const large = (h: string): boolean => JSON.stringify(firstSeen.get(h)).length >= SHARE_MIN_BYTES;
  const candidates = new Set(
    [...all].filter(([h, n]) => pinned.has(h) || (n >= 2 && large(h))).map(([h]) => h),
  );
  // A candidate only ever used inside one other candidate is written once, so it stays inline.
  const counted = uses(candidates);
  const shared = new Set(
    [...candidates].filter((h) => pinned.has(h) || (counted.get(h) ?? 0) >= 2),
  );

  const components = new Map<string, { readonly hash: string; readonly schema: Json }>();
  const share = (s: Json): Json => {
    const h = hash(s);
    if (!shared.has(h)) {
      eachSubschema(s, share);
      return s;
    }
    const name = pinned.get(h) ?? `Shared_${h.slice(0, 12)}`;
    const known = components.get(name);
    if (known === undefined) {
      components.set(name, { hash: h, schema: s });
      eachSubschema(s, share);
    } else if (known.hash !== h) {
      throw new Error(`OpenAPI: two schemas share the component name ${name}`);
    }
    return { $ref: `${REF_PREFIX}${name}` };
  };
  eachRootSchema(doc, share);

  const holder = rec(doc['components']);
  const schemas: Json = { ...rec(holder['schemas']) };
  for (const [name, { schema }] of components) {
    if (name in schemas) throw new Error(`OpenAPI: component ${name} already exists`);
    schemas[name] = schema;
  }
  const sorted = Object.keys(schemas).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  doc['components'] = {
    ...holder,
    schemas: Object.fromEntries(sorted.map((n) => [n, schemas[n]])),
  };
  return doc;
}

/** The component `schema` refers to, or `schema` itself when it is no `$ref`. */
export function resolveRef(doc: unknown, schema: unknown): unknown {
  if (!isRecord(schema) || typeof schema['$ref'] !== 'string') return schema;
  const ref = schema['$ref'];
  if (!ref.startsWith(REF_PREFIX)) throw new Error(`OpenAPI: ${ref} is not a component schema`);
  const found = rec(rec(rec(doc)['components'])['schemas'])[ref.slice(REF_PREFIX.length)];
  if (found === undefined) throw new Error(`OpenAPI: ${ref} names no component`);
  return found;
}

/** A copy of `node` with every `$ref` replaced by what it names, for readers of plain schemas. */
export function inlineRefs(doc: unknown, node: unknown, through: readonly string[] = []): unknown {
  if (isList(node)) return node.map((n) => inlineRefs(doc, n, through));
  if (!isRecord(node)) return node;
  const ref = node['$ref'];
  if (typeof ref === 'string') {
    if (through.includes(ref)) throw new Error(`OpenAPI: ${ref} refers to itself`);
    return inlineRefs(doc, resolveRef(doc, node), [...through, ref]);
  }
  return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, inlineRefs(doc, v, through)]));
}
