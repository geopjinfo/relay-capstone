import { isObject } from './document.js';
import type { HttpMethod } from './import.js';

// Schemas are read as plain values, so ones parsed from storage need no cast to be compared.
type Obj = Readonly<Record<string, unknown>>;

/** One side of an operation as a diff reads it: where it is sent and its two full schemas. */
export interface DiffOperation {
  readonly id: string;
  readonly name: string;
  readonly method: HttpMethod;
  readonly path: string;
  readonly params_schema: unknown;
  readonly output_schema: unknown;
  /** Its security alternatives; leave out on either side when one version's are unknown. */
  readonly security?: unknown;
}

/** The defs each side's schemas refer to as `#/$defs/<name>`. */
export interface DiffDefs {
  readonly before: Readonly<Record<string, unknown>>;
  readonly after: Readonly<Record<string, unknown>>;
}

export const CHANGE_KINDS = [
  'endpoint_changed',
  'auth_changed',
  'type_changed',
  'values_changed',
  'property_added',
  'property_removed',
  'required_changed',
  'closed_changed',
  'bound_changed',
  'format_changed',
  'deprecated',
  'composition_changed',
  'not_compared',
] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

export interface SchemaChange {
  /** `params` is what a step sends, `output` what it reads back. */
  readonly where: 'endpoint' | 'params' | 'output';
  /**
   * The def the change is in, by its name in the new version (the old one's when only the old
   * side was a def); null when it is in the operation's own schema. A def shared by many
   * operations is reported under each of them.
   */
  readonly def: string | null;
  /**
   * A JSON pointer into that def or schema, such as `/properties/body/properties/id`. A property
   * name over 120 characters is cut and ends in `…`, and messages cut a place past 300.
   */
  readonly pointer: string;
  readonly kind: ChangeKind;
  /** True when a step that worked against the old version can fail or misread against the new. */
  readonly breaking: boolean;
  readonly message: string;
}

export interface OperationDiff {
  readonly id: string;
  readonly name: string;
  readonly method: HttpMethod;
  readonly path: string;
  readonly breaking: boolean;
  readonly changes: readonly SchemaChange[];
  /** True when more changes were found than `changes` holds. */
  readonly truncated: boolean;
}

export const DIFF_LIMITS = Object.freeze({
  /** Changes listed per operation. */
  maxChangesPerOperation: 50,
  /** Changes listed across one diff; later operations still say whether they break. */
  maxChangesListed: 2000,
  /**
   * Work one diff may do across all its operations before it stops looking: one unit per
   * subschema pair or def pair visited and per JSON node printed to compare values (a long string
   * counts once per 64 characters). Stripe's spec against itself takes under a million.
   */
  maxComparisons: 2_000_000,
  /** Units of work between pauses, when the caller gives a pause. */
  pauseEvery: 20_000,
});

/**
 * Compares operations across versions, sharing one budget and one cache of compared def pairs, so
 * a def that many operations use is walked once per direction (REQ-495, D-1530). A change inside
 * a def is reported against the def, under every operation that reaches it.
 */
export interface OperationDiffer {
  /** Null when the two sides are the same. */
  diff(before: DiffOperation, after: DiffOperation): Promise<OperationDiff | null>;
}

type Direction = 'params' | 'output';

interface Found {
  readonly pointer: string;
  readonly kind: ChangeKind;
  readonly breaking: boolean;
  /** Built only for a change that is listed, so one that is dropped costs nothing to word. */
  readonly message: () => string;
}

/** Changes kept up to a cap per kind of severity, so a huge list never sits in memory. */
class Collected<T extends { readonly breaking: boolean }> {
  readonly breaking: T[] = [];
  readonly other: T[] = [];
  /** Every change pushed, kept or not. */
  count = 0;
  constructor(private readonly cap: number) {}
  push(f: T): void {
    this.count += 1;
    const list = f.breaking ? this.breaking : this.other;
    if (list.length < this.cap) list.push(f);
  }
  /** Breaking first, so a cut list still shows them. */
  all(): T[] {
    return [...this.breaking, ...this.other];
  }
}

interface Walk {
  readonly out: Collected<Found>;
  /** Pairs met with a ref on either side, by their key in the graph. */
  readonly edges: Set<string>;
  /** The def being walked, for messages; null for an operation's own schema. */
  readonly def: string | null;
}

interface Target {
  readonly before: unknown;
  readonly after: unknown;
  readonly dir: Direction;
  /** The def a change inside the pair is reported against: the newer side's ref, else the older's. */
  readonly def: string | null;
}

interface Pair {
  readonly changes: Collected<Found>;
  readonly edges: ReadonlySet<string>;
}

class OutOfBudget extends Error {}

const LOOP = Symbol('ref loop');

// No validation meaning, so a change to one is never reported. `deprecated` is reported on its own.
const ANNOTATIONS = new Set([
  'title',
  'description',
  'default',
  'examples',
  'readOnly',
  'writeOnly',
  'deprecated',
  '$comment',
]);
// Handled one by one below; any other keyword that differs is reported as a composition change.
const COMPARED = new Set([
  '$ref',
  'type',
  'enum',
  'const',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'format',
  'allOf',
  'anyOf',
  'oneOf',
  ...ANNOTATIONS,
]);
const LOWER_BOUNDS = [
  'minimum',
  'exclusiveMinimum',
  'minLength',
  'minItems',
  'minProperties',
  'minContains',
] as const;
const UPPER_BOUNDS = [
  'maximum',
  'exclusiveMaximum',
  'maxLength',
  'maxItems',
  'maxProperties',
  'maxContains',
] as const;
const LOWER = new Set<string>(LOWER_BOUNDS);
const BOUNDS = new Set<string>([...LOWER_BOUNDS, ...UPPER_BOUNDS, 'multipleOf']);
const LISTS = ['allOf', 'anyOf', 'oneOf'] as const;
// Keywords whose meaning depends on the other keywords beside them.
const NEIGHBOUR_READERS = [
  'additionalProperties',
  'unevaluatedProperties',
  'unevaluatedItems',
  'items',
  'prefixItems',
  'contains',
  'if',
  'then',
  'else',
];
const REF_PREFIX = '#/$defs/';

/**
 * JSON with object keys sorted, so two equal values always print the same. `charge` is called
 * with the work each node costs, and `memo` keeps an object's text so a shared one prints once.
 */
export function canonicalJson(
  value: unknown,
  charge: (units: number) => void = () => undefined,
  memo: WeakMap<object, string> = new WeakMap(),
): string {
  if (typeof value !== 'object' || value === null) {
    const text = JSON.stringify(value);
    charge(1 + Math.floor(text.length / 64));
    return text;
  }
  const known = memo.get(value);
  if (known !== undefined) return known;
  charge(1);
  let text: string;
  if (Array.isArray(value)) {
    text = `[${value.map((v: unknown) => canonicalJson(v, charge, memo)).join(',')}]`;
  } else {
    const obj: Obj = isObject(value) ? value : {};
    const keys = Object.keys(obj).sort();
    text = `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k] ?? null, charge, memo)}`).join(',')}}`;
  }
  memo.set(value, text);
  return text;
}

const escapeToken = (token: string): string => token.replaceAll('~', '~0').replaceAll('/', '~1');

/** Longest property name a pointer or message carries; a longer one is cut and ends in `…`. */
const MAX_NAME = 120;
/** Longest place name in a message. */
const MAX_LABEL = 300;

const clipName = (name: string): string =>
  name.length <= MAX_NAME ? name : `${name.slice(0, MAX_NAME - 1)}…`;

/** `/properties/body/properties/id` as `body.id`, the way a template names it. */
function shown(pointer: string): string {
  if (pointer === '') return 'the whole value';
  const parts = pointer
    .split('/')
    .slice(1)
    .map((t) => t.replaceAll('~1', '/').replaceAll('~0', '~'));
  const out: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] ?? '';
    if (part === 'properties' && i + 1 < parts.length) {
      out.push(parts[i + 1] ?? '');
      i += 1;
    } else if (part === 'items') out.push('[]');
    else out.push(`(${part})`);
  }
  return out.join('.').replaceAll('.[]', '[]');
}

/** Where a change is, for a message: `Order.items[].sku`, or `body.qty` outside any def. */
function label(walk: Walk, pointer: string): string {
  const text =
    walk.def === null
      ? shown(pointer)
      : pointer === ''
        ? walk.def
        : `${walk.def}.${shown(pointer)}`;
  return text.length <= MAX_LABEL
    ? text
    : `${text.slice(0, MAX_LABEL / 2)}…${text.slice(text.length - MAX_LABEL / 2 + 1)}`;
}

/** True when `x` is a whole multiple of `m`, allowing for float error in a decimal ratio. */
function divides(m: number, x: number): boolean {
  if (x === 0) return true;
  const q = x / m;
  // Smaller than one step can't be a multiple; past 2^53 every float is whole, so the ratio says nothing.
  if (!Number.isFinite(q) || Math.abs(q) < 0.5 || Math.abs(q) > Number.MAX_SAFE_INTEGER)
    return false;
  return Math.abs(q - Math.round(q)) <= 1e-9 * Math.max(1, Math.abs(q));
}

function typesOf(schema: Obj): Set<string> | null {
  const t = schema['type'];
  if (typeof t === 'string') return new Set([t]);
  if (Array.isArray(t)) return new Set(t.filter((x): x is string => typeof x === 'string'));
  return null;
}

/** True when every value of type `t` is also of some type in `set` (integer is a number). */
const covered = (t: string, set: ReadonlySet<string>): boolean =>
  set.has(t) || (t === 'integer' && set.has('number'));

function valuesOf(schema: Obj, canon: (v: unknown) => string): Map<string, unknown> | null {
  const e = schema['enum'];
  const listed = Array.isArray(e)
    ? new Map(e.map((v: unknown): [string, unknown] => [canon(v), v]))
    : null;
  if ('const' in schema) {
    const c = schema['const'] ?? null;
    const key = canon(c);
    // With both, only a value in each can pass.
    return listed === null || listed.has(key) ? new Map([[key, c]]) : new Map();
  }
  return listed;
}

const typeLabel = (set: ReadonlySet<string> | null): string =>
  set === null ? 'any type' : [...set].sort().join(' or ');

/** Up to five values, each cut to 40 characters, since a spec's enum strings can be any length. */
const listLabel = (values: readonly string[]): string => {
  const shownValues = values.slice(0, 5).map((v) => (v.length <= 40 ? v : `${v.slice(0, 39)}…`));
  return values.length <= 5
    ? shownValues.join(', ')
    : `${shownValues.join(', ')} and ${String(values.length - 5)} more`;
};

function requiredOf(schema: Obj): Set<string> {
  const r = schema['required'];
  return new Set(Array.isArray(r) ? r.filter((x): x is string => typeof x === 'string') : []);
}

function propertiesOf(schema: Obj): Obj {
  const p = schema['properties'];
  return isObject(p) ? p : {};
}

/** A ref alone (or with annotations beside it) stands for its target. */
function refName(schema: unknown): string | null {
  if (!isObject(schema)) return null;
  const ref = schema['$ref'];
  if (typeof ref !== 'string' || !ref.startsWith(REF_PREFIX)) return null;
  for (const key of Object.keys(schema)) if (key !== '$ref' && !ANNOTATIONS.has(key)) return null;
  return ref.slice(REF_PREFIX.length).replaceAll('~1', '/').replaceAll('~0', '~');
}

function hasRefWithSiblings(schema: unknown): boolean {
  return isObject(schema) && typeof schema['$ref'] === 'string' && refName(schema) === null;
}

/** `{$ref, ...rest}` as the ref alone and the rest; anything else as `true` and itself. */
function splitRef(schema: unknown): [unknown, unknown] {
  if (!isObject(schema) || typeof schema['$ref'] !== 'string') return [true, schema];
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) if (k !== '$ref') rest[k] = v;
  return [{ $ref: schema['$ref'] }, rest];
}

/** `true` and `{}` accept anything; `false` nothing. As an object, so the walk has one shape. */
function asObject(schema: unknown): Obj | false {
  if (schema === false) return false;
  return isObject(schema) ? schema : {};
}

export function createOperationDiffer(
  defs: DiffDefs,
  limits: {
    readonly maxComparisons?: number;
    readonly maxChangesPerOperation?: number;
    readonly maxChangesListed?: number;
    /** Called every `pauseEvery` units between pairs, so a caller can yield its event loop. */
    readonly pause?: () => Promise<void>;
    readonly pauseEvery?: number;
  } = {},
): OperationDiffer {
  const maxComparisons = limits.maxComparisons ?? DIFF_LIMITS.maxComparisons;
  const maxChanges = limits.maxChangesPerOperation ?? DIFF_LIMITS.maxChangesPerOperation;
  let listable = limits.maxChangesListed ?? DIFF_LIMITS.maxChangesListed;
  let comparisons = 0;
  let pausedAt = 0;
  const pauseEvery = limits.pauseEvery ?? DIFF_LIMITS.pauseEvery;

  // Every pair of schemas where either side is a ref is a node of one graph: walked once, with
  // its own changes and the pairs it refers to. A walk never follows a ref; an operation then
  // collects the pairs it reaches, so shared defs, cycles and long ref chains cost one walk each
  // and never deepen the stack.
  const ids = new WeakMap<object, number>();
  let nextId = 0;
  function sideKey(v: unknown): string {
    const ref = refName(v);
    if (ref !== null) return `r:${ref}`;
    if (typeof v === 'object' && v !== null) {
      let id = ids.get(v);
      if (id === undefined) {
        id = nextId;
        nextId += 1;
        ids.set(v, id);
      }
      return `o:${String(id)}`;
    }
    return `p:${JSON.stringify(v)}`;
  }
  const targets = new Map<string, Target>();
  const pairs = new Map<string, Pair>();

  function pair(key: string): Pair {
    const known = pairs.get(key);
    if (known !== undefined) return known;
    const t = targets.get(key);
    if (t === undefined) throw new Error(`no pair ${key}`);
    const walk: Walk = { out: new Collected(maxChanges), edges: new Set(), def: t.def };
    const before = resolve(t.before, defs.before);
    const after = resolve(t.after, defs.after);
    if (before === LOOP || after === LOOP)
      walk.out.push({
        pointer: '',
        kind: 'composition_changed',
        breaking: true,
        message: () =>
          `${t.def ?? 'the whole value'} refers to itself with no schema between; whether old values still fit isn't checked`,
      });
    else compare(before, after, t.dir, '', walk);
    const made = { changes: walk.out, edges: walk.edges };
    pairs.set(key, made);
    return made;
  }

  /** A ref's target, past defs that are only another ref; LOOP when those come back round. */
  function resolve(v: unknown, side: Readonly<Record<string, unknown>>): unknown {
    let name = refName(v);
    if (name === null) return v;
    const seen = new Set<string>();
    for (;;) {
      charge(1);
      if (seen.has(name)) return LOOP;
      seen.add(name);
      const body = side[name] ?? false;
      const next = refName(body);
      if (next === null) return body;
      name = next;
    }
  }

  function charge(units: number): void {
    comparisons += units;
    if (comparisons > maxComparisons) throw new OutOfBudget();
  }
  /** A property name as a pointer token, cut to MAX_NAME; reading a long name costs its length. */
  function token(name: string): string {
    charge(Math.floor(name.length / 64));
    return escapeToken(clipName(name));
  }
  const memo = new WeakMap<object, string>();
  const canon = (v: unknown): string => canonicalJson(v, charge, memo);

  /**
   * A ref with siblings as one object, when its def and the siblings can't interact: an object
   * def with no `$ref`, no key in common with them and no keyword that reads its neighbours.
   */
  function merged(schema: unknown, side: Readonly<Record<string, unknown>>): Obj | null {
    if (!isObject(schema)) return null;
    const [ref, rest] = splitRef(schema);
    const name = refName(ref);
    const body = name === null ? undefined : side[name];
    if (!isObject(body) || !isObject(rest) || '$ref' in body) return null;
    for (const key of Object.keys(rest)) if (key in body) return null;
    for (const part of [body, rest])
      for (const key of NEIGHBOUR_READERS) if (key in part) return null;
    return { ...body, ...rest };
  }

  function compare(
    before: unknown,
    after: unknown,
    dir: Direction,
    pointer: string,
    walk: Walk,
  ): void {
    charge(1);
    const sidedA = hasRefWithSiblings(before);
    const sidedB = hasRefWithSiblings(after);
    if (sidedA || sidedB) {
      // Against an inline schema, read the ref and its siblings as one object where that is exact,
      // so an equivalent rewrite isn't a change.
      const other = sidedA ? after : before;
      if (sidedA !== sidedB && !(isObject(other) && '$ref' in other)) {
        const one = sidedA ? merged(before, defs.before) : merged(after, defs.after);
        if (one !== null) {
          compare(sidedA ? one : before, sidedA ? after : one, dir, pointer, walk);
          return;
        }
      }
      // Otherwise both must hold: compare the ref and the rest apart, like an allOf of two parts.
      const [refA, restA] = splitRef(before);
      const [refB, restB] = splitRef(after);
      compare(refA, refB, dir, pointer, walk);
      compare(restA, restB, dir, pointer, walk);
      return;
    }
    const beforeRef = refName(before);
    const afterRef = refName(after);
    if (beforeRef !== null || afterRef !== null) {
      const key = `${dir}\u0000${sideKey(before)}\u0000${sideKey(after)}`;
      if (!targets.has(key)) targets.set(key, { before, after, dir, def: afterRef ?? beforeRef });
      walk.edges.add(key);
      return;
    }
    const a = asObject(before);
    const b = asObject(after);
    if (a === false || b === false) {
      if (a === b) return;
      // A side that accepts nothing: going there takes every value away, coming from it adds them.
      const narrowed = b === false;
      walk.out.push({
        pointer,
        kind: 'type_changed',
        breaking: dir === 'params' ? narrowed : !narrowed,
        message: () =>
          `${label(walk, pointer)} ${narrowed ? 'now accepts no value' : 'now accepts values where it took none'}`,
      });
      return;
    }
    compareObjects(a, b, dir, pointer, walk);
  }

  function compareObjects(a: Obj, b: Obj, dir: Direction, pointer: string, walk: Walk): void {
    // Messages print the place, so a long one costs its length.
    charge(Math.floor(pointer.length / 64));
    const where = (): string => label(walk, pointer);
    // params: a step's old values must still be accepted. output: what comes back must still be
    // something the step's readers were told to expect.
    const params = dir === 'params';

    const ta = typesOf(a);
    const tb = typesOf(b);
    const sameTypes =
      ta === null || tb === null
        ? ta === tb
        : ta.size === tb.size && [...ta].every((t) => tb.has(t));
    if (!sameTypes) {
      const lost = ta === null ? tb !== null : tb !== null && [...ta].some((t) => !covered(t, tb));
      const gained =
        tb === null ? ta !== null : ta !== null && [...tb].some((t) => !covered(t, ta));
      walk.out.push({
        pointer,
        kind: 'type_changed',
        breaking: params ? lost : gained,
        message: () => `${where()} was ${typeLabel(ta)}, now ${typeLabel(tb)}`,
      });
    }

    const va = valuesOf(a, canon);
    const vb = valuesOf(b, canon);
    if (va !== null || vb !== null) {
      const dropped = va === null ? [] : [...va.keys()].filter((k) => vb !== null && !vb.has(k));
      const added = vb === null ? [] : [...vb.keys()].filter((k) => va !== null && !va.has(k));
      if (va === null) {
        walk.out.push({
          pointer,
          kind: 'values_changed',
          breaking: params,
          message: () => `${where()} now takes only ${listLabel([...(vb?.keys() ?? [])])}`,
        });
      } else if (vb === null) {
        walk.out.push({
          pointer,
          kind: 'values_changed',
          breaking: !params,
          message: () => `${where()} is no longer limited to a list of values`,
        });
      } else {
        if (dropped.length > 0)
          walk.out.push({
            pointer,
            kind: 'values_changed',
            breaking: params,
            message: () => `${where()} no longer has ${listLabel(dropped)}`,
          });
        if (added.length > 0)
          walk.out.push({
            pointer,
            kind: 'values_changed',
            breaking: !params,
            message: () => `${where()} adds ${listLabel(added)}`,
          });
      }
    }

    if (a['format'] !== b['format']) {
      const fa = typeof a['format'] === 'string' ? a['format'] : 'none';
      const fb = typeof b['format'] === 'string' ? b['format'] : 'none';
      // A format added narrows what a value may be; one dropped widens it.
      const narrowed = fb !== 'none';
      walk.out.push({
        pointer,
        kind: 'format_changed',
        breaking: params ? narrowed : fa !== 'none',
        message: () => `${where()} format was ${fa}, now ${fb}`,
      });
    }

    for (const key of BOUNDS) {
      if (canon(a[key] ?? null) === canon(b[key] ?? null)) continue;
      const before = a[key];
      const after = b[key];
      let tighter = after !== undefined && before === undefined;
      let looser = after === undefined && before !== undefined;
      if (typeof before === 'number' && typeof after === 'number') {
        if (key === 'multipleOf') {
          // 2 to 4 drops values; 4 to 2 adds them; 2 to 3 does both.
          tighter = !divides(after, before);
          looser = !divides(before, after);
        } else {
          tighter = LOWER.has(key) ? after > before : after < before;
          looser = !tighter;
        }
      } else if (before !== undefined && after !== undefined) {
        tighter = true;
        looser = true;
      }
      walk.out.push({
        pointer,
        kind: 'bound_changed',
        breaking: params ? tighter : looser,
        message: () =>
          `${where()} ${key} was ${before === undefined ? 'unset' : JSON.stringify(before)}, now ${after === undefined ? 'unset' : JSON.stringify(after)}`,
      });
    }

    if (a['deprecated'] !== true && b['deprecated'] === true)
      walk.out.push({
        pointer,
        kind: 'deprecated',
        breaking: false,
        message: () => `${where()} is now deprecated`,
      });

    const pa = propertiesOf(a);
    const pb = propertiesOf(b);
    const ra = requiredOf(a);
    const rb = requiredOf(b);
    charge(Object.keys(pa).length + Object.keys(pb).length + ra.size + rb.size);
    const closedA = a['additionalProperties'] === false;
    const closedB = b['additionalProperties'] === false;
    // A name the newer object no longer lists is still sent by old steps: only an object that
    // takes any other name as it is (no additionalProperties or unevaluatedProperties rule) keeps
    // accepting it.
    const free = (v: unknown): boolean =>
      v === undefined || v === true || (isObject(v) && Object.keys(v).length === 0);
    const othersFree = free(b['additionalProperties']) && free(b['unevaluatedProperties']);
    for (const name of Object.keys(pa)) {
      const at = `${pointer}/properties/${token(name)}`;
      if (!Object.hasOwn(pb, name)) {
        walk.out.push({
          pointer: at,
          kind: 'property_removed',
          // A closed object refuses the name a step still sends; an output field a step reads is gone.
          breaking: params ? !othersFree : true,
          message: () =>
            params
              ? `${label(walk, at)} is no longer taken`
              : `${label(walk, at)} is no longer returned`,
        });
        continue;
      }
      if (ra.has(name) !== rb.has(name)) {
        const nowRequired = rb.has(name);
        walk.out.push({
          pointer: at,
          kind: 'required_changed',
          breaking: params ? nowRequired : !nowRequired,
          message: () =>
            nowRequired
              ? `${label(walk, at)} is now required`
              : `${label(walk, at)} is now optional`,
        });
      }
      compare(pa[name] ?? true, pb[name] ?? true, dir, at, walk);
    }
    for (const name of Object.keys(pb)) {
      if (Object.hasOwn(pa, name)) continue;
      const at = `${pointer}/properties/${token(name)}`;
      const required = rb.has(name);
      walk.out.push({
        pointer: at,
        kind: 'property_added',
        breaking: params && required,
        message: () =>
          params
            ? `${label(walk, at)} is new${required ? ' and required' : ''}`
            : `${label(walk, at)} is newly returned`,
      });
    }
    // Required names with no property schema still bind what a value must hold.
    for (const name of ra)
      if (!rb.has(name) && !Object.hasOwn(pa, name)) {
        const at = `${pointer}/properties/${token(name)}`;
        walk.out.push({
          pointer: at,
          kind: 'required_changed',
          breaking: !params,
          message: () => `${label(walk, at)} is now optional`,
        });
      }
    for (const name of rb)
      if (!ra.has(name) && !Object.hasOwn(pb, name)) {
        const at = `${pointer}/properties/${token(name)}`;
        walk.out.push({
          pointer: at,
          kind: 'required_changed',
          breaking: params,
          message: () => `${label(walk, at)} is now required`,
        });
      }

    if (closedA !== closedB) {
      walk.out.push({
        pointer,
        kind: 'closed_changed',
        breaking: params && closedB,
        message: () =>
          closedB
            ? `${where()} no longer allows properties it doesn't list`
            : `${where()} now allows properties it doesn't list`,
      });
    } else if (
      isObject(a['additionalProperties'] ?? null) ||
      isObject(b['additionalProperties'] ?? null)
    ) {
      compare(
        a['additionalProperties'] ?? true,
        b['additionalProperties'] ?? true,
        dir,
        `${pointer}/additionalProperties`,
        walk,
      );
    }

    if ('items' in a || 'items' in b)
      compare(a['items'] ?? true, b['items'] ?? true, dir, `${pointer}/items`, walk);

    for (const key of LISTS) {
      const la = a[key];
      const lb = b[key];
      if (la === undefined && lb === undefined) continue;
      if (Array.isArray(la) && Array.isArray(lb) && la.length === lb.length) {
        // Same shape: each part compared with its counterpart is enough to keep the whole sound.
        la.forEach((part, i) => {
          compare(part, lb[i] ?? true, dir, `${pointer}/${key}/${String(i)}`, walk);
        });
        continue;
      }
      walk.out.push({
        pointer,
        kind: 'composition_changed',
        breaking: true,
        message: () =>
          `${where()} ${key} changed shape; whether old values still fit isn't checked`,
      });
    }

    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (COMPARED.has(key) || BOUNDS.has(key)) continue;
      if (canon(a[key] ?? null) === canon(b[key] ?? null)) continue;
      walk.out.push({
        pointer,
        kind: 'composition_changed',
        breaking: true,
        message: () => `${where()} ${key} changed; whether old values still fit isn't checked`,
      });
    }
  }

  return {
    async diff(before, after) {
      const found = new Collected<Found & { where: SchemaChange['where']; def: string | null }>(
        maxChanges,
      );
      if (before.method !== after.method || before.path !== after.path)
        found.push({
          where: 'endpoint',
          def: null,
          pointer: '',
          kind: 'endpoint_changed',
          breaking: true,
          message: () =>
            `${before.method.toUpperCase()} ${before.path} is now ${after.method.toUpperCase()} ${after.path}`,
        });
      if (
        before.security !== undefined &&
        after.security !== undefined &&
        JSON.stringify(before.security) !== JSON.stringify(after.security)
      )
        found.push({
          where: 'endpoint',
          def: null,
          pointer: '',
          kind: 'auth_changed',
          // A connection set up for the old schemes may not carry the new ones.
          breaking: true,
          message: () => 'the authentication it accepts changed',
        });
      try {
        for (const dir of ['params', 'output'] as const) {
          const root: Walk = { out: new Collected(maxChanges), edges: new Set(), def: null };
          compare(
            dir === 'params' ? before.params_schema : before.output_schema,
            dir === 'params' ? after.params_schema : after.output_schema,
            dir,
            '',
            root,
          );
          for (const f of root.out.all()) found.push({ ...f, where: dir, def: null });
          found.count += root.out.count - root.out.breaking.length - root.out.other.length;
          // Every pair the schema reaches, once, each with its own changes.
          const seen = new Set<string>(root.edges);
          const queue = [...root.edges];
          for (let key = queue.pop(); key !== undefined; key = queue.pop()) {
            charge(1);
            if (limits.pause !== undefined && comparisons - pausedAt >= pauseEvery) {
              pausedAt = comparisons;
              await limits.pause();
            }
            const reached = pair(key);
            const def = targets.get(key)?.def ?? null;
            for (const f of reached.changes.all()) found.push({ ...f, where: dir, def });
            found.count +=
              reached.changes.count -
              reached.changes.breaking.length -
              reached.changes.other.length;
            for (const next of reached.edges)
              if (!seen.has(next)) {
                seen.add(next);
                queue.push(next);
              }
          }
        }
      } catch (err) {
        if (!(err instanceof OutOfBudget)) throw err;
        found.push({
          where: 'endpoint',
          def: null,
          pointer: '',
          kind: 'not_compared',
          breaking: true,
          message: () => 'too large to compare in one diff; treat it as breaking',
        });
      }
      if (found.count === 0) return null;
      const listed = found.all().slice(0, Math.min(maxChanges, listable));
      listable -= listed.length;
      return {
        id: after.id,
        name: after.name,
        method: after.method,
        path: after.path,
        breaking: found.breaking.length > 0,
        changes: listed.map((f) => ({
          where: f.where,
          def: f.def,
          pointer: f.pointer,
          kind: f.kind,
          breaking: f.breaking,
          message: f.message(),
        })),
        truncated: found.count > listed.length,
      };
    },
  };
}

export interface OperationRef {
  readonly id: string;
  readonly name: string;
  readonly method: HttpMethod;
  readonly path: string;
}

export interface SpecDiff {
  readonly added: readonly OperationRef[];
  readonly removed: readonly OperationRef[];
  readonly changed: readonly OperationDiff[];
  /** True when any operation was removed or changed in a breaking way. */
  readonly breaking: boolean;
}

const ref = (o: DiffOperation): OperationRef => ({
  id: o.id,
  name: o.name,
  method: o.method,
  path: o.path,
});

/** Two whole versions compared by operation id: added, removed and changed, in spec order. */
export async function diffSpecs(
  before: {
    readonly operations: readonly DiffOperation[];
    readonly defs: Readonly<Record<string, unknown>>;
  },
  after: {
    readonly operations: readonly DiffOperation[];
    readonly defs: Readonly<Record<string, unknown>>;
  },
): Promise<SpecDiff> {
  const differ = createOperationDiffer({ before: before.defs, after: after.defs });
  const old = new Map(before.operations.map((o) => [o.id, o]));
  const now = new Set(after.operations.map((o) => o.id));
  const added: OperationRef[] = [];
  const changed: OperationDiff[] = [];
  for (const o of after.operations) {
    const was = old.get(o.id);
    if (was === undefined) {
      added.push(ref(o));
      continue;
    }
    const d = await differ.diff(was, o);
    if (d !== null) changed.push(d);
  }
  const removed = before.operations.filter((o) => !now.has(o.id)).map(ref);
  return {
    added,
    removed,
    changed,
    breaking: removed.length > 0 || changed.some((c) => c.breaking),
  };
}
