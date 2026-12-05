import type { CatalogNode, WorkflowDefinition } from '@relay/contract';
import { templateParts } from './template-parts.js';

/** Only what the approval checks read from the catalog, so a test can pass the pack's own. */
export type ApprovalCatalog = readonly Pick<
  CatalogNode,
  'type' | 'requires_approval' | 'templatable'
>[];

type Flow = Pick<WorkflowDefinition, 'entry' | 'nodes'>;
type Step = WorkflowDefinition['nodes'][number];

/** A value a sensitive step reads that an approval's message never shows. */
export interface Unshown {
  readonly stepId: string;
  readonly param: string;
  /** The reference as the step writes it, `{{...}}` included. */
  readonly raw: string;
  /** The trimmed path inside the braces, which is what "shown" compares. */
  readonly path: string;
}

const EDGE_KEYS = ['next', 'on_true', 'on_false'] as const;

// Lint's graph (`packages/engine/src/validate/graph.ts`): the first node with an id owns it, every
// edge key counts whatever the type, and a link to an unknown id goes nowhere.
function graphOf(def: Flow): { entry: number | undefined; next: number[][] } {
  const byId = new Map<string, number>();
  def.nodes.forEach((n, i) => {
    if (!byId.has(n.id)) byId.set(n.id, i);
  });
  const next = def.nodes.map((n) => {
    const out = new Set<number>();
    for (const key of EDGE_KEYS) {
      const t = n[key];
      const i = t == null ? undefined : byId.get(t);
      if (i !== undefined) out.add(i);
    }
    return [...out];
  });
  return { entry: byId.get(def.entry), next };
}

/**
 * The approvals from which `target` is reached with no other approval in between, counting only
 * those a run can reach: publish lint's `nearestGates`, which a root test holds this to.
 */
export function gatesBefore(def: Flow, target: number): number[] {
  const { entry, next } = graphOf(def);
  const live = new Set<number>();
  const walk = entry === undefined ? [] : [entry];
  for (let i = 0; i < walk.length; i++) {
    const n = walk[i];
    if (n === undefined || live.has(n)) continue;
    live.add(n);
    walk.push(...(next[n] ?? []));
  }
  const preds = new Map<number, number[]>();
  next.forEach((succ, n) => {
    for (const s of succ) preds.set(s, [...(preds.get(s) ?? []), n]);
  });
  const gates = new Set<number>();
  const seen = new Set<number>();
  const queue = [...(preds.get(target) ?? [])];
  for (let i = 0; i < queue.length; i++) {
    const n = queue[i];
    if (n === undefined || seen.has(n) || !live.has(n)) continue;
    seen.add(n);
    if (def.nodes[n]?.type === 'approval') {
      gates.add(n);
      continue;
    }
    queue.push(...(preds.get(n) ?? []));
  }
  return [...gates].sort((a, b) => a - b);
}

function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap(stringsIn);
  return [];
}

/** The data references (input or a step's output) in a value, in order. */
function dataRefs(value: unknown): { raw: string; path: string }[] {
  return stringsIn(value).flatMap((text) =>
    templateParts(text).flatMap((p) =>
      p.kind === 'ref' && p.ref.kind !== 'not_data' ? [{ raw: p.raw, path: p.ref.path }] : [],
    ),
  );
}

function shownBy(gate: Step | undefined): Set<string> {
  return new Set(dataRefs(gate?.params?.['message']).map((r) => r.path));
}

/** A sensitive step's values per templatable param; a type the catalog doesn't mark is never sensitive. */
function sensitiveUses(step: Step, catalog: ApprovalCatalog): Unshown[] {
  const spec = catalog.find((c) => c.type === step.type);
  if (spec?.requires_approval !== true) return [];
  const params = step.params ?? {};
  return spec.templatable.flatMap((param) =>
    Object.hasOwn(params, param)
      ? dataRefs(params[param]).map((r) => ({ stepId: step.id, param, ...r }))
      : [],
  );
}

/**
 * What the sensitive steps that `gate` guards (it is one of their nearest approvals) read and its
 * message doesn't show, once per path, in step then param order.
 */
export function unshownAt(def: Flow, gate: number, catalog: ApprovalCatalog): Unshown[] {
  if (def.nodes[gate]?.type !== 'approval') return [];
  const shown = shownBy(def.nodes[gate]);
  const out: Unshown[] = [];
  const listed = new Set<string>();
  def.nodes.forEach((step, index) => {
    const uses = sensitiveUses(step, catalog);
    if (uses.length === 0 || !gatesBefore(def, index).includes(gate)) return;
    for (const use of uses) {
      if (shown.has(use.path) || listed.has(use.path)) continue;
      listed.add(use.path);
      out.push(use);
    }
  });
  return out;
}

/** For one param of a sensitive step: each nearest approval that doesn't show some of its values. */
export function missingFor(
  def: Flow,
  step: number,
  param: string,
  catalog: ApprovalCatalog,
): { gateIndex: number; gateId: string; raws: string[] }[] {
  const node = def.nodes[step];
  if (node === undefined) return [];
  const uses = sensitiveUses(node, catalog).filter((u) => u.param === param);
  if (uses.length === 0) return [];
  return gatesBefore(def, step).flatMap((gateIndex) => {
    const gate = def.nodes[gateIndex];
    if (gate === undefined) return [];
    const shown = shownBy(gate);
    const raws = [
      ...new Map(uses.filter((u) => !shown.has(u.path)).map((u) => [u.path, u.raw])).values(),
    ];
    return raws.length === 0 ? [] : [{ gateIndex, gateId: gate.id, raws }];
  });
}

/** The message, its trailing blank space trimmed, with one `<field>: {{path}}` line per value added at the end. */
export function showIn(message: string, raws: readonly string[]): string {
  const lines = raws.map((raw) => {
    const part = templateParts(raw)[0];
    const ref = part?.kind === 'ref' ? part.ref : undefined;
    // The field's own name; a whole output is named by its step, the whole input as "input".
    const name =
      ref === undefined || ref.kind === 'not_data'
        ? 'value'
        : (ref.field.at(-1) ?? (ref.kind === 'node' ? `${ref.nodeId} output` : 'input'));
    return `${name}: ${raw}`;
  });
  const base = message.replace(/\s+$/, '');
  return [...(base === '' ? [] : [base]), ...lines].join('\n');
}
