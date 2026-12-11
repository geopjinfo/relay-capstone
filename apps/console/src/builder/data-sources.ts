import type { CatalogNode, WorkflowDefinition } from '@relay/contract';
import { plainText } from '@relay/contract/narrate';
import { humanize, SEGMENT, type TemplateRef } from './template-parts.js';

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Where a value can be read from the step being edited (REQ-319). */
export type Availability = 'always' | 'some_paths';

export interface DataField {
  /** The template path, `trigger.body.order_id` or `nodes.classify.output.category`. */
  readonly path: string;
  /** "Order id", or "Customer › Email" for a nested field. */
  readonly label: string;
  /** An example value as one capped line of text, when a sample or example gives one. */
  readonly sample?: string;
}

export interface DataSource {
  readonly kind: 'trigger' | 'node';
  /** The step id; null for the trigger. */
  readonly id: string | null;
  readonly name: string;
  readonly availability: Availability;
  readonly fields: readonly DataField[];
}

/** Example data per source: the trigger's body and each step's output, keyed by step id. */
export interface SampleData {
  readonly trigger?: unknown;
  readonly outputs?: Readonly<Record<string, unknown>>;
}

type StepDef = WorkflowDefinition['nodes'][number];
/** Only what reading the flow needs, so a frozen engine definition passes too. */
interface Flow {
  readonly entry: string;
  readonly nodes: readonly Readonly<StepDef>[];
}

const EDGE_KEYS = ['next', 'on_true', 'on_false'] as const;
// Deep enough for an address or a line item; a schema nested past this is picked as a whole.
const MAX_DEPTH = 3;
const SAMPLE_MAX = 60;
// A sample with thousands of keys stays a list a person can scan; the rest are under Everything.
const MAX_FIELDS = 200;

/**
 * A key or id the picker can write into a path: one the resolver addresses, with no hidden or
 * reordering characters, since the path is shown as it is written.
 */
export const addressable = (key: string): boolean => SEGMENT.test(key) && plainText(key) === key;

interface Graph {
  readonly entry: number | undefined;
  readonly byId: ReadonlyMap<string, number>;
  readonly next: readonly (readonly number[])[];
}

// Read the way publish reads it (engine `validate/graph.ts`): an id names its first node, and an
// edge to an unknown id goes nowhere.
function graphOf(def: Flow): Graph {
  const byId = new Map<string, number>();
  def.nodes.forEach((n, i) => {
    if (!byId.has(n.id)) byId.set(n.id, i);
  });
  const next = def.nodes.map((n) => {
    const out = new Set<number>();
    for (const key of EDGE_KEYS) {
      const target = n[key];
      const i = typeof target === 'string' ? byId.get(target) : undefined;
      if (i !== undefined) out.add(i);
    }
    return [...out];
  });
  return { entry: byId.get(def.entry), byId, next };
}

/** Breadth-first from `starts`, never entering `avoid`; the order a person reads a flow in. */
function walk(g: Graph, starts: readonly number[], avoid?: number): number[] {
  const seen = new Set<number>();
  const order: number[] = [];
  const queue = [...starts];
  for (let i = 0; i < queue.length; i++) {
    const n = queue[i];
    if (n === undefined || n === avoid || seen.has(n)) continue;
    seen.add(n);
    order.push(n);
    queue.push(...(g.next[n] ?? []));
  }
  return order;
}

/** `X ∈ dom(U)` when every path from entry to U passes X; the engine lint's iterative form. */
function dominators(g: Graph): Map<number, Set<number>> {
  const out = new Map<number, Set<number>>();
  if (g.entry === undefined) return out;
  const entry = g.entry;
  const reach = walk(g, [entry]);
  const preds = new Map<number, number[]>();
  for (const n of reach) {
    for (const s of g.next[n] ?? []) preds.set(s, [...(preds.get(s) ?? []), n]);
  }
  for (const n of reach) out.set(n, n === entry ? new Set([n]) : new Set(reach));
  let changed = true;
  while (changed) {
    changed = false;
    for (const n of reach) {
      if (n === entry) continue;
      let meet: Set<number> | undefined;
      for (const p of preds.get(n) ?? []) {
        const dp = out.get(p);
        if (dp === undefined) continue;
        meet = meet === undefined ? new Set(dp) : new Set([...meet].filter((x) => dp.has(x)));
      }
      const nextSet = new Set(meet ?? []);
      nextSet.add(n);
      const cur = out.get(n);
      if (cur === undefined || cur.size !== nextSet.size || [...nextSet].some((x) => !cur.has(x))) {
        out.set(n, nextSet);
        changed = true;
      }
    }
  }
  return out;
}

type Reach = readonly { readonly id: string; readonly availability: Availability }[];

// The answer depends on the links alone, and a key press in a step's settings changes no link:
// keyed by them, typing in a 200-step workflow skips the graph walks (D-1902).
let lastReach: { readonly key: string; readonly reach: Reach } | undefined;

function linksKey(def: Flow, nodeId: string): string {
  const parts: (string | null)[] = [nodeId, def.entry];
  for (const n of def.nodes) {
    parts.push(n.id);
    for (const key of EDGE_KEYS) {
      const target = n[key];
      // A missing edge and an edge to '' are not the same link.
      parts.push(typeof target === 'string' ? target : null);
    }
  }
  return JSON.stringify(parts);
}

/** Steps that reach `target` in one or more moves: one walk back along the links. */
function reaching(g: Graph, target: number): Set<number> {
  const preds = g.next.map((): number[] => []);
  g.next.forEach((outs, from) => {
    for (const to of outs) preds[to]?.push(from);
  });
  const seen = new Set<number>();
  const queue = [...(preds[target] ?? [])];
  for (let i = 0; i < queue.length; i++) {
    const n = queue[i];
    if (n === undefined || seen.has(n)) continue;
    seen.add(n);
    queue.push(...(preds[n] ?? []));
  }
  return seen;
}

/**
 * Which steps' outputs step `nodeId` can read, in reading order, and whether each one has always
 * run by then or only on some paths. The rule is publish lint's (REQ-312): a source counts when a
 * run reaches it before the step's first visit and can go on from it to the step, and it is
 * "always" when it dominates the step. A step can't read its own output.
 */
export function availableSteps(def: Flow, nodeId: string): Reach {
  const key = linksKey(def, nodeId);
  if (lastReach?.key === key) return lastReach.reach;
  const g = graphOf(def);
  const target = g.byId.get(nodeId);
  let reach: Reach = [];
  if (g.entry !== undefined && target !== undefined) {
    const firstVisit = new Set(walk(g, [g.entry], target));
    const dom = dominators(g).get(target);
    const leadsOn = reaching(g, target);
    reach = walk(g, [g.entry]).flatMap((source) => {
      const node = def.nodes[source];
      if (node === undefined || source === target || !firstVisit.has(source)) return [];
      if (!leadsOn.has(source)) return [];
      return [{ id: node.id, availability: dom?.has(source) === true ? 'always' : 'some_paths' }];
    });
  }
  lastReach = { key, reach };
  return reach;
}

/** An example value as text: one line, no hidden characters, short enough for a row. */
export function sampleText(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const flat = plainText(text);
  if (flat.length <= SAMPLE_MAX) return flat;
  // Never cut between the two halves of a surrogate pair.
  const cut = /[\ud800-\udbff]/.test(flat.charAt(SAMPLE_MAX - 2)) ? SAMPLE_MAX - 2 : SAMPLE_MAX - 1;
  return `${flat.slice(0, cut)}…`;
}

function own(value: unknown, key: string): unknown {
  return isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

function fieldsOf(
  schema: unknown,
  sample: unknown,
  prefix: string,
  label: string,
  depth: number,
  budget: { left: number },
): DataField[] {
  const props = own(schema, 'properties');
  const keys = isObject(props) ? Object.keys(props) : [];
  // With no schema, a sample's own keys still say what the data holds.
  if (isObject(sample)) for (const k of Object.keys(sample)) if (!keys.includes(k)) keys.push(k);
  return keys.flatMap((key): DataField[] => {
    if (!addressable(key) || budget.left <= 0) return [];
    budget.left--;
    const prop = own(props, key);
    const title = own(prop, 'title');
    const name =
      typeof title === 'string' && title.trim() !== ''
        ? plainText(title)
        : plainText(humanize(key));
    const path = `${prefix}.${key}`;
    const value = own(sample, key);
    const full = label === '' ? name : `${label} › ${name}`;
    const shown = sampleText(value);
    const field: DataField = {
      path,
      label: full,
      ...(shown === undefined ? {} : { sample: shown }),
    };
    const nested =
      depth < MAX_DEPTH && (isObject(own(prop, 'properties')) || isObject(value))
        ? fieldsOf(prop, value, path, full, depth + 1, budget)
        : [];
    return [field, ...nested];
  });
}

// The whole object, last: an http body or a log line may want all of it as JSON.
function withWhole(fields: DataField[], path: string, sample: unknown): DataField[] {
  const shown = sampleText(sample);
  return [
    ...fields,
    { path, label: 'Everything', ...(shown === undefined ? {} : { sample: shown }) },
  ];
}

/** The schema a step answers with: the catalog's, or for an AI step its own `output_schema`. */
export function outputSchemaOf(node: StepDef, catalog: readonly CatalogNode[]): unknown {
  const entry = catalog.find((c) => c.type === node.type);
  if (entry === undefined) return undefined;
  if (entry.output_schema !== null) return entry.output_schema;
  return entry.output_schema_param === null
    ? undefined
    : own(node.params, entry.output_schema_param);
}

// A key press changes one node, so the other steps' fields are kept from the last call rather
// than walked again for every earlier step of a 200-step flow (D-1902).
const fieldsCache = new WeakMap<
  Readonly<StepDef>,
  {
    readonly catalog: readonly CatalogNode[];
    readonly sample: unknown;
    readonly fields: DataField[];
  }
>();

function outputFields(
  node: Readonly<StepDef>,
  catalog: readonly CatalogNode[],
  sample: unknown,
): DataField[] {
  const hit = fieldsCache.get(node);
  // Until the catalog loads the editor passes a new `[]` each render; all empty lists are alike.
  const sameCatalog =
    hit !== undefined &&
    (hit.catalog === catalog || (hit.catalog.length === 0 && catalog.length === 0));
  if (sameCatalog && hit.sample === sample) return hit.fields;
  const path = `nodes.${node.id}.output`;
  const fields = withWhole(
    fieldsOf(outputSchemaOf(node, catalog), sample, path, '', 1, { left: MAX_FIELDS }),
    path,
    sample,
  );
  fieldsCache.set(node, { catalog, sample, fields });
  return fields;
}

/** What the data picker lists for one step: the trigger's input, then each earlier step's output. */
export function dataSources(
  def: WorkflowDefinition,
  nodeId: string,
  opts: {
    readonly catalog: readonly CatalogNode[];
    readonly names?: Readonly<Record<string, string>>;
    readonly samples?: SampleData;
  },
): DataSource[] {
  const trigger: DataSource = {
    kind: 'trigger',
    id: null,
    name: 'Input',
    availability: 'always',
    fields: withWhole(
      fieldsOf(def.usage?.input_schema, opts.samples?.trigger, 'trigger.body', '', 1, {
        left: MAX_FIELDS,
      }),
      'trigger.body',
      opts.samples?.trigger,
    ),
  };
  // First of an id, as graphOf reads it.
  const byId = new Map<string, Readonly<StepDef>>();
  for (const n of def.nodes) if (!byId.has(n.id)) byId.set(n.id, n);
  const steps = availableSteps(def, nodeId).flatMap(({ id, availability }): DataSource[] => {
    const node = byId.get(id);
    // An id like `fetch.order` can't be written as a path the engine reads as data.
    if (node === undefined || !addressable(id)) return [];
    return [
      {
        kind: 'node',
        id,
        name: stepName(id, opts.names),
        availability,
        fields: outputFields(node, opts.catalog, opts.samples?.outputs?.[id]),
      },
    ];
  });
  return [trigger, ...steps];
}

export function stepName(id: string, names?: Readonly<Record<string, string>>): string {
  const name = names !== undefined && Object.hasOwn(names, id) ? names[id]?.trim() : undefined;
  return plainText(name === undefined || name === '' ? id : name);
}

/** What a chip says about a reference, read against the step it sits in. */
export type RefState = 'ok' | 'some_paths' | 'never' | 'missing_step' | 'not_data';

export function refState(
  ref: TemplateRef,
  def: WorkflowDefinition,
  available: readonly { readonly id: string; readonly availability: Availability }[],
): RefState {
  if (ref.kind === 'not_data') return 'not_data';
  if (ref.kind === 'trigger') return 'ok';
  if (!def.nodes.some((n) => n.id === ref.nodeId)) return 'missing_step';
  const hit = available.find((a) => a.id === ref.nodeId);
  if (hit === undefined) return 'never';
  return hit.availability === 'always' ? 'ok' : 'some_paths';
}

/**
 * A chip's words: "Input › Order id", "classify › Category", or "classify › Everything". A field
 * the picker lists keeps the picker's label (a schema title, say); any other path is humanized.
 */
export function refLabel(
  ref: TemplateRef,
  opts: { names?: Readonly<Record<string, string>>; sources?: readonly DataSource[] } = {},
): string {
  if (ref.kind === 'not_data') return 'Not data';
  const source = ref.kind === 'trigger' ? 'Input' : stepName(ref.nodeId, opts.names);
  const listed = opts.sources?.flatMap((s) => s.fields).find((f) => f.path === ref.path);
  if (listed !== undefined) return `${source} › ${listed.label}`;
  if (ref.field.length === 0) return `${source} › Everything`;
  return [source, ...ref.field.map((f) => plainText(humanize(f)))].join(' › ');
}
