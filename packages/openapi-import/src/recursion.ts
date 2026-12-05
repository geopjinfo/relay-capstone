import { isJsonObject, type Json, type JsonObject } from './document.js';

function isJsonArray(value: Json): value is readonly Json[] {
  return Array.isArray(value);
}

// Keywords whose subschemas apply to a child of the value, each child to at most one of them.
const DESCEND = new Set([
  'items',
  'additionalProperties',
  'unevaluatedProperties',
  'unevaluatedItems',
]);
const DESCEND_LIST = new Set(['prefixItems']);
const DESCEND_MAP = new Set(['properties']);
// Keywords whose subschemas apply again to the same value (or overlap with the ones above).
const SAME_LEVEL = new Set(['not', 'if', 'then', 'else', 'contains', 'propertyNames']);
const SAME_LEVEL_LIST = new Set(['allOf', 'anyOf', 'oneOf']);
const SAME_LEVEL_MAP = new Set(['dependentSchemas']);

const DEF_PREFIX = '#/$defs/';

export function refName(node: JsonObject): string | undefined {
  const ref = node['$ref'];
  return typeof ref === 'string' && ref.startsWith(DEF_PREFIX)
    ? ref.slice(DEF_PREFIX.length)
    : undefined;
}

/** The direct subschemas of a normalized schema; keyword values that are data are skipped. */
function subschemas(node: JsonObject): Json[] {
  const out: Json[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (DESCEND.has(key) || SAME_LEVEL.has(key)) out.push(value);
    else if ((DESCEND_LIST.has(key) || SAME_LEVEL_LIST.has(key)) && isJsonArray(value)) {
      for (const item of value) out.push(item);
    } else if ((DESCEND_MAP.has(key) || SAME_LEVEL_MAP.has(key)) && isJsonObject(value)) {
      for (const item of Object.values(value)) out.push(item);
    }
  }
  return out;
}

/** Every `$defs` reference in a schema, once per place it appears. */
export function refSites(schema: Json): string[] {
  const out: string[] = [];
  const stack: Json[] = [schema];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (!isJsonObject(node)) continue;
    const name = refName(node);
    if (name !== undefined) out.push(name);
    for (const sub of subschemas(node)) stack.push(sub);
  }
  return out;
}

/** Subschema objects in a schema, references not followed. */
export function schemaNodes(schema: Json): number {
  let count = 0;
  const stack: Json[] = [schema];
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (!isJsonObject(node)) continue;
    count += 1;
    for (const sub of subschemas(node)) stack.push(sub);
  }
  return count;
}

interface Sites {
  /** Cycle members this def evaluates on the same value. */
  readonly same: string[];
  /** Cycle members it evaluates on a child, by the keyword (and key) that reaches the child. */
  readonly slots: Map<string, number>;
}

function sitesIn(schema: Json, inCycle: (name: string) => boolean): Sites {
  const same: string[] = [];
  const slots = new Map<string, number>();
  const stack: { node: Json; slot: string | undefined }[] = [{ node: schema, slot: undefined }];
  for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
    const { node, slot } = top;
    if (!isJsonObject(node)) continue;
    const name = refName(node);
    if (name !== undefined && inCycle(name)) {
      if (slot === undefined) same.push(name);
      else slots.set(slot, (slots.get(slot) ?? 0) + 1);
    }
    for (const [key, value] of Object.entries(node)) {
      if (DESCEND.has(key) || key === 'contains' || key === 'propertyNames') {
        stack.push({ node: value, slot: slot ?? key });
      } else if (SAME_LEVEL.has(key)) stack.push({ node: value, slot });
      else if (SAME_LEVEL_LIST.has(key) && isJsonArray(value)) {
        for (const v of value) stack.push({ node: v, slot });
      } else if (SAME_LEVEL_MAP.has(key) && isJsonObject(value)) {
        for (const v of Object.values(value)) stack.push({ node: v, slot });
      } else if (DESCEND_LIST.has(key) && isJsonArray(value)) {
        value.forEach((v, i) => stack.push({ node: v, slot: slot ?? `${key}/${String(i)}` }));
      } else if (DESCEND_MAP.has(key) && isJsonObject(value)) {
        for (const [k, v] of Object.entries(value))
          stack.push({ node: v, slot: slot ?? `${key}/${k}` });
      }
    }
  }
  return { same, slots };
}

// Keywords that reach every child of their kind, so they overlap with each named child.
const OBJECT_ANY = ['additionalProperties', 'unevaluatedProperties'];
const ARRAY_ANY = ['items', 'unevaluatedItems', 'contains'];

function overlapping(slots: ReadonlyMap<string, number>): boolean {
  const any = (keys: readonly string[]): number =>
    keys.reduce((n, k) => n + (slots.get(k) ?? 0), 0);
  const objects = any(OBJECT_ANY);
  const arrays = any(ARRAY_ANY);
  if (objects > 1 || arrays > 1 || (slots.get('propertyNames') ?? 0) > 1) return true;
  for (const [slot, n] of slots) {
    if (slot.startsWith('properties/') && n + objects > 1) return true;
    if (slot.startsWith('prefixItems/') && n + arrays > 1) return true;
  }
  return false;
}

/**
 * Why validating against a cycle of defs could blow up, or undefined when it can't. A cycle is
 * safe when every turn of it moves to a child value and each child is entered at most once per
 * turn. `A = anyOf[{properties: {c: A}}, {properties: {c: A}}]` enters `c` twice, so each level
 * doubles the work and a 150-byte body takes seconds; `A = anyOf[A, ...]` never moves on at all.
 */
export function recursionProblem(
  component: readonly string[],
  schemaOf: (name: string) => Json,
): string | undefined {
  const members = new Set(component);
  const sites = new Map(
    component.map((n): [string, Sites] => [n, sitesIn(schemaOf(n), (m) => members.has(m))]),
  );
  for (const start of component) {
    const total = new Map<string, number>();
    let visits = 0;
    const walk = (name: string, path: ReadonlySet<string>): string | undefined => {
      visits += 1;
      if (visits > MAX_VISITS) return `${start} evaluates too many of its own references at once`;
      const s = sites.get(name);
      if (s === undefined) return undefined;
      for (const [slot, n] of s.slots) total.set(slot, (total.get(slot) ?? 0) + n);
      for (const next of s.same) {
        if (path.has(next)) return `${next} refers back to itself without moving to a child value`;
        const problem = walk(next, new Set([...path, next]));
        if (problem !== undefined) return problem;
      }
      return undefined;
    };
    const problem = walk(start, new Set([start]));
    if (problem !== undefined) return problem;
    if (overlapping(total))
      return `${start} can check one child value against its cycle more than once`;
  }
  return undefined;
}

const MAX_VISITS = 1000;

/**
 * Strongly connected components of the def graph, iteratively (Tarjan), so 10,000 defs in a
 * chain can't overflow the stack. Components come out with every component they reach first.
 */
export function cycles(graph: ReadonlyMap<string, readonly string[]>): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const out: string[][] = [];
  let next = 0;
  for (const root of graph.keys()) {
    if (index.has(root)) continue;
    const work: { node: string; edge: number }[] = [{ node: root, edge: 0 }];
    index.set(root, next);
    low.set(root, next);
    next += 1;
    stack.push(root);
    onStack.add(root);
    while (work.length > 0) {
      const top = work[work.length - 1];
      if (top === undefined) break;
      const edges = graph.get(top.node) ?? [];
      const to = edges[top.edge];
      if (to !== undefined) {
        top.edge += 1;
        if (!graph.has(to)) continue;
        if (!index.has(to)) {
          index.set(to, next);
          low.set(to, next);
          next += 1;
          stack.push(to);
          onStack.add(to);
          work.push({ node: to, edge: 0 });
        } else if (onStack.has(to)) {
          low.set(top.node, Math.min(low.get(top.node) ?? 0, index.get(to) ?? 0));
        }
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent !== undefined) {
        low.set(parent.node, Math.min(low.get(parent.node) ?? 0, low.get(top.node) ?? 0));
      }
      if (low.get(top.node) === index.get(top.node)) {
        const component: string[] = [];
        for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
          onStack.delete(n);
          component.push(n);
          if (n === top.node) break;
        }
        out.push(component);
      }
    }
  }
  return out;
}

export interface Width {
  /** Subschemas checked against the value at this schema's root, references followed. */
  readonly here: number;
  /** The most checked against any one value anywhere under it. */
  readonly max: number;
}

/**
 * How many subschemas one value can be checked against at once. Wide `anyOf` lists (or a
 * chain of `allOf` refs) cost that much for every value in a body, so a 2 KB array of zeros
 * against 20,000 branches takes seconds; the importer caps it.
 */
export function widthOf(schema: Json, refWidth: (name: string) => Width | undefined): Width {
  let max = 0;
  const walk = (node: Json): number => {
    if (!isJsonObject(node)) return 1;
    let here = 1;
    const name = refName(node);
    if (name !== undefined) {
      const ref = refWidth(name);
      if (ref !== undefined) {
        here += ref.here;
        max = Math.max(max, ref.max);
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (SAME_LEVEL.has(key) && key !== 'contains' && key !== 'propertyNames') here += walk(value);
      else if (SAME_LEVEL_LIST.has(key) && isJsonArray(value)) {
        for (const v of value) here += walk(v);
      } else if (SAME_LEVEL_MAP.has(key) && isJsonObject(value)) {
        for (const v of Object.values(value)) here += walk(v);
      } else if (DESCEND.has(key) || key === 'contains' || key === 'propertyNames') walk(value);
      else if (DESCEND_LIST.has(key) && isJsonArray(value)) {
        for (const v of value) walk(v);
      } else if (DESCEND_MAP.has(key) && isJsonObject(value)) {
        for (const v of Object.values(value)) walk(v);
      }
    }
    here = Math.min(here, WIDTH_CAP);
    max = Math.max(max, here);
    return here;
  };
  const here = walk(schema);
  return { here, max };
}

// Widths stop growing here, past any limit, so long ref chains can't overflow a number.
const WIDTH_CAP = 1_000_000_000;
