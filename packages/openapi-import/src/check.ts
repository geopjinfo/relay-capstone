import { compileInputSchema, INPUT_SCHEMA_FORMATS, INPUT_SCHEMA_LIMITS } from '@relay/engine';
import { isJsonObject, type Json, type JsonObject } from './document.js';
import { OPENAPI_IMPORT_LIMITS as LIMITS } from './limits.js';

const SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null', 'object', 'array']);
const FORMATS: ReadonlySet<string> = new Set(INPUT_SCHEMA_FORMATS);
const COUNTS = ['minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties'];
const NUMBERS = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'];
const LONE_SURROGATE = /\p{Cs}/u;

/**
 * The part of an imported schema a step checks at run time, in the engine's input_schema
 * grammar (D-360, D-1292): types, properties, required, closed objects, items, scalar enums and
 * consts, linear formats and size bounds, with refs and allOf parts merged in. Every check is
 * linear in the value, so no spec can make one slow. What the grammar can't say (anyOf, oneOf,
 * not, if, tuples, unevaluated*, dependent*) is left unchecked: the check accepts everything the
 * full schema accepts, and only some of what it refuses.
 */
export function checkSchema(
  schema: Json,
  defs: Readonly<Record<string, Json>>,
  cache: Map<string, JsonObject> = new Map(),
): JsonObject {
  // A check that runs out of budget is cut wherever the walk happened to be, so one deep branch
  // can leave its siblings unchecked. Retrying with a shallower last level cuts every branch at
  // the same depth instead (#466). Depth 2: compileCheck wraps the check one level down.
  for (let last: number = INPUT_SCHEMA_LIMITS.depth; ; last -= 1) {
    const budget = { nodes: LIMITS.maxCheckNodes, cut: false };
    const out = reduce(schema, { defs, cache, budget, last }, 2);
    if (!budget.cut || last <= 2) return out;
  }
}

interface Session {
  readonly defs: Readonly<Record<string, Json>>;
  /** Checks for a bare `{$ref}` by def name, depth and last level, shared by every operation of an import. */
  readonly cache: Map<string, JsonObject>;
  /**
   * Parts, refs and property names left to visit, and subschemas left to write; each costs a
   * unit. A cached check costs its written-out size each time it is reused (#466).
   */
  readonly budget: Budget;
  /** The deepest level this attempt checks; its children go unchecked. */
  readonly last: number;
}

interface Budget {
  nodes: number;
  /** Set once anything was left out for lack of budget. */
  cut: boolean;
}

/** Subschemas in a check once written out, where a shared object counts at every place it sits. */
const writtenSize = new WeakMap<JsonObject, number>();
const sizeOf = (check: Json | undefined): number =>
  isJsonObject(check) ? (writtenSize.get(check) ?? 1) : 0;

interface Merged {
  readonly scalars: Map<string, Json>;
  readonly properties: Map<string, Json>;
  readonly required: Set<string>;
  truncated: boolean;
  closed: boolean;
  extra: Json | undefined;
  items: Json | undefined;
}

function reduce(schema: Json, session: Session, depth: number): JsonObject {
  const { defs, budget } = session;
  const bare = bareRef(schema);
  const cacheKey =
    bare === undefined ? undefined : `${bare}@${String(depth)}/${String(session.last)}`;
  const cached = cacheKey === undefined ? undefined : session.cache.get(cacheKey);
  if (cached !== undefined) {
    // Reuse is free to build but not to write out or compile, so it spends what it adds.
    const size = sizeOf(cached);
    if (budget.nodes < size) {
      budget.cut = true;
      return {};
    }
    budget.nodes -= size;
    return cached;
  }
  if (!spend(budget)) return {};
  // Whether this check is whole: only then may other operations reuse it.
  const cutBefore = budget.cut;
  budget.cut = false;
  const m: Merged = {
    scalars: new Map(),
    properties: new Map(),
    required: new Set(),
    truncated: false,
    closed: false,
    extra: undefined,
    items: undefined,
  };
  // A value must meet every allOf part and a ref's target, so each one's rules may apply.
  // Stopping early only drops rules, so the check stays sound; a def merges in at most once.
  const parts: Json[] = [schema];
  const merged = new Set<string>();
  for (let part = parts.pop(); part !== undefined; part = parts.pop()) {
    if (!isJsonObject(part)) continue;
    const ref = part['$ref'];
    if (typeof ref === 'string' && ref.startsWith('#/$defs/')) {
      const name = ref.slice('#/$defs/'.length);
      const target = defs[name];
      if (target !== undefined && !merged.has(name) && spend(budget)) {
        merged.add(name);
        parts.push(target);
      }
    }
    const allOf = part['allOf'];
    if (isJsonArray(allOf)) {
      for (const p of allOf) {
        if (!spend(budget)) break;
        parts.push(p);
      }
    }
    // At the last level properties aren't written, so their names mustn't use up the budget.
    mergePart(m, part, budget, depth < session.last);
  }
  const out: Record<string, Json> = Object.fromEntries(m.scalars);
  if (m.properties.size > INPUT_SCHEMA_LIMITS.properties) m.truncated = true;
  // At the grammar's last level a value's children go unchecked, so it can't be closed either.
  if (depth >= session.last) {
    if (m.required.size > 0 && m.required.size <= INPUT_SCHEMA_LIMITS.properties) {
      out['required'] = [...m.required];
    }
    writtenSize.set(out, 1);
    if (cutBefore) budget.cut = true;
    return out;
  }
  if (!m.truncated && m.properties.size > 0) {
    out['properties'] = Object.fromEntries<Json>(
      [...m.properties].map(([name, sub]) => [name, reduce(sub, session, depth + 1)]),
    );
  }
  if (m.required.size > 0 && m.required.size <= INPUT_SCHEMA_LIMITS.properties) {
    out['required'] = [...m.required];
  }
  // Closing with the merged names is looser than any one part's closed list, so it stays sound,
  // but only while every name made it in.
  if (m.closed && !m.truncated) out['additionalProperties'] = false;
  else if (!m.truncated && m.extra !== undefined) {
    out['additionalProperties'] = reduce(m.extra, session, depth + 1);
  }
  if (m.items !== undefined) out['items'] = reduce(m.items, session, depth + 1);
  const props = out['properties'];
  writtenSize.set(
    out,
    1 +
      (isJsonObject(props) ? Object.values(props).reduce<number>((n, c) => n + sizeOf(c), 0) : 0) +
      sizeOf(out['additionalProperties']) +
      sizeOf(out['items']),
  );
  // A check cut short by the budget is still sound, but too weak to hand to other operations.
  const whole = !wasCut(budget);
  if (cutBefore) budget.cut = true;
  if (cacheKey !== undefined && whole) session.cache.set(cacheKey, out);
  return out;
}

function bareRef(schema: Json): string | undefined {
  if (!isJsonObject(schema)) return undefined;
  const keys = Object.keys(schema);
  const ref = schema['$ref'];
  return keys.length === 1 && typeof ref === 'string' && ref.startsWith('#/$defs/')
    ? ref.slice('#/$defs/'.length)
    : undefined;
}

// Read through a call: the nested walks set the flag, which TypeScript's narrowing can't see.
function wasCut(budget: Budget): boolean {
  return budget.cut;
}

function spend(budget: Budget): boolean {
  if (budget.nodes <= 0) {
    budget.cut = true;
    return false;
  }
  budget.nodes -= 1;
  return true;
}

function mergePart(m: Merged, part: JsonObject, budget: Budget, withProperties: boolean): void {
  for (const key of ['type', 'enum', 'const', 'format', ...COUNTS, ...NUMBERS]) {
    const value = part[key];
    if (m.scalars.has(key) || value === undefined) continue;
    const kept = scalarKeyword(key, value);
    if (kept !== undefined) m.scalars.set(key, kept);
  }
  const props = withProperties ? part['properties'] : undefined;
  if (isJsonObject(props) && tooMany(props)) m.truncated = true;
  else if (isJsonObject(props)) {
    for (const [name, sub] of Object.entries(props)) {
      if (!spend(budget)) {
        m.truncated = true;
        break;
      }
      // Ajv throws on a property name with a lone surrogate.
      if (LONE_SURROGATE.test(name)) m.truncated = true;
      else if (!m.properties.has(name)) m.properties.set(name, sub);
    }
  }
  const req = part['required'];
  // A list past the grammar's limit can't be kept; skipping it only drops rules.
  if (isJsonArray(req) && req.length <= INPUT_SCHEMA_LIMITS.properties) {
    for (const n of req) if (typeof n === 'string') m.required.add(n);
  }
  const extra = part['additionalProperties'];
  if (extra === false) m.closed = true;
  else if (isJsonObject(extra) && m.extra === undefined) m.extra = extra;
  // After prefixItems, items only covers the later elements, which the grammar can't say.
  const items = part['items'];
  if (isJsonObject(items) && part['prefixItems'] === undefined && m.items === undefined) {
    m.items = items;
  }
}

// A part can be reached through many refs; counting its names once keeps that cheap.
const counted = new WeakMap<object, boolean>();
function tooMany(props: JsonObject): boolean {
  let over = counted.get(props);
  if (over === undefined) {
    over = Object.keys(props).length > INPUT_SCHEMA_LIMITS.properties;
    counted.set(props, over);
  }
  return over;
}

function isJsonArray(value: Json | undefined): value is readonly Json[] {
  return Array.isArray(value);
}

function scalarKeyword(key: string, value: Json): Json | undefined {
  if (key === 'type') {
    const types: readonly Json[] = isJsonArray(value) ? value : [value];
    const ok =
      types.length > 0 &&
      types.every((t) => typeof t === 'string' && SCALAR_TYPES.has(t)) &&
      new Set(types).size === types.length;
    return ok ? value : undefined;
  }
  if (key === 'enum') {
    return isJsonArray(value) && value.length > 0 && value.length <= INPUT_SCHEMA_LIMITS.enum
      ? value
      : undefined;
  }
  if (key === 'const') return typeof value === 'object' && value !== null ? undefined : value;
  if (key === 'format') return typeof value === 'string' && FORMATS.has(value) ? value : undefined;
  if (COUNTS.includes(key)) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      ? value
      : undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return key === 'multipleOf' && value <= 0 ? undefined : value;
}

/** Compiles a check for any value (the grammar's root must be an object, so it is wrapped). */
export function compileCheck(check: JsonObject): ReturnType<typeof compileInputSchema> {
  return compileInputSchema({
    type: 'object',
    properties: { value: check },
    required: ['value'],
    additionalProperties: false,
  });
}
