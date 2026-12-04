import type { WorkflowDefinition } from '@relay/contract';
import {
  checkEdge,
  done,
  fail,
  freeId,
  isCondition,
  pointEdge,
  targetOf,
  type EdgeRef,
  type EditResult,
  type NodeDef,
} from './edits.js';

export const CLIP_KIND = 'relay.steps';
export const CLIP_MAX_NODES = 200;
export const CLIP_MAX_BYTES = 1024 * 1024;

// The contract's CREDENTIAL_HEADER and REDACTED; the console imports contract types only, and a
// unit test keeps these equal.
export const CREDENTIAL_HEADER =
  /^(authorization|proxy-authorization|cookie|x-relay-secret|x-api-key|api-key)$/i;
export const REDACTED = '[Redacted]';

const NODE_KEYS = new Set(['id', 'type', 'params', 'next', 'on_true', 'on_false']);
const LINKS = ['next', 'on_true', 'on_false'] as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function redacted(node: NodeDef): NodeDef {
  const headers = node.params?.['headers'];
  if (node.params === undefined || !isRecord(headers)) return node;
  const safe: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    safe[name] = CREDENTIAL_HEADER.test(name) ? REDACTED : value;
  }
  return { ...node, params: { ...node.params, headers: safe } };
}

/** Selected ids in run order: the order a walk from the entry meets them, then the rest. */
function runOrder(definition: WorkflowDefinition, ids: ReadonlySet<string>): NodeDef[] {
  const byId = new Map(definition.nodes.map((n) => [n.id, n]));
  const order: string[] = [];
  const seen = new Set<string>();
  const queue = definition.entry === '' ? [] : [definition.entry];
  for (let i = 0; i < queue.length; i += 1) {
    const id = queue[i];
    const node = id === undefined ? undefined : byId.get(id);
    if (id === undefined || node === undefined || seen.has(id)) continue;
    seen.add(id);
    order.push(id);
    for (const port of isCondition(node)
      ? (['on_true', 'on_false'] as const)
      : (['next'] as const)) {
      const t = node[port];
      if (t != null) queue.push(t);
    }
  }
  for (const n of definition.nodes) if (!seen.has(n.id)) order.push(n.id);
  return order.flatMap((id) => {
    const node = byId.get(id);
    return node !== undefined && ids.has(id) ? [node] : [];
  });
}

/**
 * The selection as `text/plain` JSON: run order, links out of the selection set to End,
 * credential headers redacted. Null when nothing selected is a step.
 */
export function copySteps(definition: WorkflowDefinition, ids: readonly string[]): string | null {
  const picked = new Set(ids);
  const nodes = runOrder(definition, picked).map((node) => {
    const out: NodeDef = redacted({ ...node });
    for (const port of LINKS) {
      const t = node[port];
      if (t != null && !picked.has(t)) out[port] = null;
    }
    return out;
  });
  if (nodes.length === 0) return null;
  return JSON.stringify({ kind: CLIP_KIND, version: 1, nodes }, null, 2);
}

export type ParsedClip =
  | { readonly ok: true; readonly nodes: readonly NodeDef[] }
  | { readonly ok: false; readonly message: string };

const bad = (message: string): ParsedClip => ({ ok: false, message });

function parseNode(raw: unknown, i: number): NodeDef | string {
  const where = `Step ${String(i + 1)}`;
  if (!isRecord(raw)) return `${where} isn't an object.`;
  const extra = Object.keys(raw).find((k) => !NODE_KEYS.has(k));
  if (extra !== undefined) return `${where} has an unknown key, ${extra}.`;
  const { id, type, params } = raw;
  if (typeof id !== 'string' || id === '') return `${where} has no id.`;
  if (typeof type !== 'string' || type === '') return `${where} has no type.`;
  if (params !== undefined && !isRecord(params)) return `${where}'s params aren't an object.`;
  const node: NodeDef = { id, type, ...(params === undefined ? {} : { params }) };
  for (const port of LINKS) {
    const t = raw[port];
    if (t === undefined) continue;
    if (t !== null && typeof t !== 'string') return `${where}'s ${port} isn't a step id.`;
    node[port] = t;
  }
  return node;
}

/**
 * Reads pasted text strictly: anything but a clip this builder wrote, whole and self-contained,
 * pastes nothing. Hand-written because the console doesn't load zod; a unit test holds it to
 * the contract's NodeDefinition.
 */
export function parseClip(text: string): ParsedClip {
  if (new TextEncoder().encode(text).length > CLIP_MAX_BYTES) {
    return bad('The clipboard holds more than 1 MiB.');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return bad("The clipboard doesn't hold copied steps.");
  }
  if (!isRecord(raw) || raw['kind'] !== CLIP_KIND) {
    return bad("The clipboard doesn't hold copied steps.");
  }
  const extra = Object.keys(raw).find((k) => k !== 'kind' && k !== 'version' && k !== 'nodes');
  if (extra !== undefined) return bad(`The copied steps have an unknown key, ${extra}.`);
  if (raw['version'] !== 1) return bad('The copied steps come from a newer builder.');
  const list = raw['nodes'];
  if (!Array.isArray(list) || list.length === 0) return bad('The clipboard holds no steps.');
  if (list.length > CLIP_MAX_NODES) {
    return bad(`At most ${String(CLIP_MAX_NODES)} steps paste at once.`);
  }
  const nodes: NodeDef[] = [];
  for (const [i, item] of list.entries()) {
    const node = parseNode(item, i);
    if (typeof node === 'string') return bad(node);
    nodes.push(node);
  }
  const ids = new Set<string>();
  for (const n of nodes) {
    if (ids.has(n.id)) return bad(`Two copied steps are both ${n.id}.`);
    ids.add(n.id);
  }
  for (const n of nodes) {
    for (const port of LINKS) {
      const t = n[port];
      if (t != null && !ids.has(t)) return bad(`${n.id} links to ${t}, which wasn't copied.`);
    }
  }
  return { ok: true, nodes };
}

/**
 * Pastes parsed steps on an edge under fresh ids. The first takes the edge; every open `next`
 * in the clip goes on where the edge went. A fresh id also means a `[Redacted]` header can
 * never be restored from another step's stored value (REQ-314's restore rule matches by id).
 */
export function pasteSteps(
  definition: WorkflowDefinition,
  clip: readonly NodeDef[],
  edge: EdgeRef,
): EditResult & { readonly ids?: readonly string[] } {
  const first = clip[0];
  if (first === undefined) return fail('bad_clipboard', 'The clipboard holds no steps.');
  const wrong = checkEdge(definition, edge);
  if (wrong !== null) return wrong;
  const onward = targetOf(definition, edge) ?? null;
  const taken = new Set<string>();
  const renamed = new Map<string, string>();
  for (const n of clip) {
    const id = freeId(definition, `${n.id}_copy`, taken);
    taken.add(id);
    renamed.set(n.id, id);
  }
  const pasted = clip.map((n) => {
    const out: NodeDef = { ...n, id: renamed.get(n.id) ?? n.id };
    for (const port of LINKS) {
      const t = n[port];
      if (t != null) out[port] = renamed.get(t) ?? null;
    }
    if (!isCondition(n) && out.next == null) out.next = onward;
    return out;
  });
  const head = renamed.get(first.id) ?? first.id;
  const added = { ...definition, nodes: [...definition.nodes, ...pasted] };
  return { ...done(pointEdge(added, edge, head)), ids: pasted.map((n) => n.id) };
}
