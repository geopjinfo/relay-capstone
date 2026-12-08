// Undo actions compiled into a failure handler (REQ-583, D-1546). Plain TypeScript with no schema
// library, so the builder chunk can import it as it does check-before-send. The handler is an
// ordinary `on_failure` workflow (REQ-238): a check and an undo step per undoable node, newest
// first, so there is no engine change, no error edge and no saga runner.

import type { PatternDefinition, PatternNode } from './check-before-send.js';

/** What to run when a node that succeeded must be undone, written as if it sat in the source. */
export interface UndoAction {
  readonly type: string;
  readonly params: Readonly<Record<string, unknown>>;
  /** Ask a person first. The undo of a node type that needs approval always asks. */
  readonly approval?: { readonly message: string };
}

export interface UndoSource extends PatternDefinition {
  readonly id: string;
  readonly name?: string;
}

export interface UndoHandlerOptions {
  /** The handler workflow's id; the source names it in `on_failure`. */
  readonly id: string;
  readonly name?: string;
  /** The catalog's `requires_approval` by node type. */
  readonly requiresApproval: (type: string) => boolean;
}

export interface UndoHandlerDefinition {
  readonly id: string;
  readonly name: string;
  readonly trigger: { readonly type: 'on_failure' };
  readonly entry: string;
  readonly limits: { readonly max_steps: number };
  readonly nodes: readonly PatternNode[];
}

export type UndoHandlerResult =
  | { readonly ok: true; readonly definition: UndoHandlerDefinition; readonly order: string[] }
  | {
      readonly ok: false;
      readonly reason: 'no_undos' | 'unknown_node' | 'unreachable_node' | 'bad_id' | 'id_collision';
      readonly nodeId?: string;
    };

const EDGES = ['next', 'on_true', 'on_false'] as const;
// The engine's template path segments (resolve.ts); a node id outside them can't be named.
const SEGMENT = /^[^\s.{}[\]]+$/;
const TEMPLATE = /\{\{(.*?)\}\}/gs;
const PATH = /^[^\s.{}[\]]+(\.[^\s.{}[\]]+)*$/;
const FAILED = 'trigger.body.failed_run';

/** The handler's node ids for one undoable node. */
export function undoNodeIds(nodeId: string): {
  readonly check: string;
  readonly approval: string;
  readonly action: string;
} {
  return {
    check: `undo_check_${nodeId}`,
    approval: `undo_approve_${nodeId}`,
    action: `undo_${nodeId}`,
  };
}

const defaultApproval = (nodeId: string): string =>
  `Undo ${nodeId} of failed run {{${FAILED}.id}}? Rejecting stops the undos still to run.`;

/**
 * Rewrites a template written in the source's terms to the handler's: `nodes.X.output` reads the
 * failed run's output of X, and `trigger.body` its input. Anything else is left for publish.
 */
export function toHandlerTemplate(text: string): string {
  return text.replace(TEMPLATE, (whole, inner: string) => {
    const path = inner.trim();
    if (!PATH.test(path)) return whole;
    const segments = path.split('.');
    const [root, second, third] = segments;
    if (root === 'trigger' && second === 'body') {
      return `{{${[FAILED, 'input', ...segments.slice(2)].join('.')}}}`;
    }
    if (root === 'nodes' && second !== undefined && third === 'output') {
      return `{{${[FAILED, 'steps', second, 'output', ...segments.slice(3)].join('.')}}}`;
    }
    return whole;
  });
}

function rewrite(value: unknown): unknown {
  if (typeof value === 'string') return toHandlerTemplate(value);
  if (Array.isArray(value)) return value.map(rewrite);
  if (typeof value === 'object' && value !== null) {
    // A secret reference stays exactly as written.
    if (Object.keys(value).length === 1 && Object.hasOwn(value, '$secret')) return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewrite(v)]));
  }
  return value;
}

/**
 * The source's nodes in an order where, ignoring loop back edges, every node comes after all the
 * nodes that can run before it (reverse postorder of a depth-first walk from the entry). Where
 * branches meet again, a node on either branch still precedes the node they meet at.
 */
function runOrder(source: PatternDefinition): string[] {
  const byId = new Map(source.nodes.map((n) => [n.id, n]));
  const seen = new Set<string>();
  const post: string[] = [];
  // Iterative, so a long chain can't overflow the stack: each frame keeps its next edge index.
  const frames: { id: string; edge: number }[] = [];
  const enter = (id: string) => {
    if (seen.has(id) || !byId.has(id)) return;
    seen.add(id);
    frames.push({ id, edge: 0 });
  };
  enter(source.entry);
  while (frames.length > 0) {
    const top = frames[frames.length - 1];
    if (top === undefined) break;
    const node = byId.get(top.id);
    const edge = EDGES[top.edge];
    if (node === undefined || edge === undefined) {
      frames.pop();
      post.push(top.id);
      continue;
    }
    top.edge += 1;
    const to = node[edge];
    if (typeof to === 'string') enter(to);
  }
  return post.reverse();
}

/**
 * Compiles the undo actions of `source`'s nodes into one failure handler. Each undoable node gets
 * a check on `failed_run.succeeded_nodes`, then its undo (behind an approval when asked for or
 * when its type needs one), and the checks run in the reverse of the order the source runs the
 * nodes in, so the newest work is undone first. A node that never succeeded is skipped. Inside a
 * loop no static order is exact; such a node is undone once, from its latest output.
 */
export function compileUndoHandler(
  source: UndoSource,
  undos: Readonly<Record<string, UndoAction>>,
  opts: UndoHandlerOptions,
): UndoHandlerResult {
  const ids = Object.keys(undos);
  if (ids.length === 0) return { ok: false, reason: 'no_undos' };
  const known = new Set(source.nodes.map((n) => n.id));
  for (const id of ids) {
    if (!known.has(id)) return { ok: false, reason: 'unknown_node', nodeId: id };
    // A quote or backslash in an id would let its JSON form match inside another id's.
    if (!SEGMENT.test(id) || /["\\]/.test(id)) {
      return { ok: false, reason: 'bad_id', nodeId: id };
    }
  }
  const reach = runOrder(source);
  for (const id of ids) {
    if (!reach.includes(id)) return { ok: false, reason: 'unreachable_node', nodeId: id };
  }
  const order = reach.filter((id) => Object.hasOwn(undos, id)).reverse();

  const nodes: PatternNode[] = [];
  for (const [i, id] of order.entries()) {
    const undo = undos[id];
    if (undo === undefined) continue;
    const names = undoNodeIds(id);
    const after = order[i + 1];
    const nextCheck = after === undefined ? null : undoNodeIds(after).check;
    const ask = undo.approval !== undefined || opts.requiresApproval(undo.type);
    nodes.push({
      id: names.check,
      type: 'condition',
      // An array of ids renders as JSON, so the quoted id matches one whole entry only.
      params: { left: `{{${FAILED}.succeeded_nodes}}`, op: 'contains', right: JSON.stringify(id) },
      on_true: ask ? names.approval : names.action,
      on_false: nextCheck,
    });
    if (ask) {
      nodes.push({
        id: names.approval,
        type: 'approval',
        params: {
          // The default is already in the handler's terms; only the author's message is rewritten.
          message:
            undo.approval === undefined
              ? defaultApproval(id)
              : toHandlerTemplate(undo.approval.message),
        },
        next: names.action,
      });
    }
    nodes.push({
      id: names.action,
      type: undo.type,
      params: Object.fromEntries(Object.entries(undo.params).map(([k, v]) => [k, rewrite(v)])),
      next: nextCheck,
    });
  }
  const first = order[0];
  if (first === undefined) return { ok: false, reason: 'no_undos' };
  // `undo_check_x` for node x is also the action id of a node named `check_x`.
  const taken = new Set<string>();
  for (const n of nodes) {
    if (taken.has(n.id)) return { ok: false, reason: 'id_collision', nodeId: n.id };
    taken.add(n.id);
  }
  return {
    ok: true,
    order,
    definition: {
      id: opts.id,
      name: opts.name ?? `Undo ${source.name ?? source.id}`,
      trigger: { type: 'on_failure' },
      entry: undoNodeIds(first).check,
      // Every node runs at most once.
      limits: { max_steps: nodes.length },
      nodes,
    },
  };
}

/** A workflow that may be a compiled handler, as the api returns it. */
export interface UndoHandlerInput {
  readonly trigger: { readonly type: string };
  readonly entry: string;
  readonly nodes: readonly PatternNode[];
}

export type UndoHandlerRead =
  | { readonly ok: true; readonly undos: Readonly<Record<string, UndoAction>> }
  | { readonly ok: false; readonly reason: 'not_compiled'; readonly nodeId?: string };

/**
 * The inverse of toHandlerTemplate: the handler's failed-run paths back in the source's terms.
 * A failed-run path no source template rewrites to (its `id`, `error_code`) means the text was
 * not compiled from one, so it is refused rather than guessed at.
 */
export function fromHandlerTemplate(
  text: string,
): { readonly ok: true; readonly text: string } | { readonly ok: false } {
  // An object, so the flag set inside the callback isn't narrowed away outside it.
  const seen = { foreign: false };
  const out = text.replace(TEMPLATE, (whole, inner: string) => {
    const path = inner.trim();
    if (!PATH.test(path)) return whole;
    const segments = path.split('.');
    if (segments.slice(0, 3).join('.') !== FAILED) return whole;
    const [, , , field, node, output] = segments;
    if (field === 'input') return `{{${['trigger', 'body', ...segments.slice(4)].join('.')}}}`;
    if (field === 'steps' && node !== undefined && output === 'output') {
      return `{{${['nodes', node, 'output', ...segments.slice(6)].join('.')}}}`;
    }
    seen.foreign = true;
    return whole;
  });
  return seen.foreign ? { ok: false } : { ok: true, text: out };
}

function unwrite(value: unknown): { ok: true; value: unknown } | { ok: false } {
  if (typeof value === 'string') {
    const back = fromHandlerTemplate(value);
    return back.ok ? { ok: true, value: back.text } : back;
  }
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    for (const item of value) {
      const back = unwrite(item);
      if (!back.ok) return back;
      items.push(back.value);
    }
    return { ok: true, value: items };
  }
  if (typeof value === 'object' && value !== null) {
    if (Object.keys(value).length === 1 && Object.hasOwn(value, '$secret')) {
      return { ok: true, value };
    }
    const entries: [string, unknown][] = [];
    for (const [k, v] of Object.entries(value)) {
      const back = unwrite(v);
      if (!back.ok) return back;
      entries.push([k, back.value]);
    }
    return { ok: true, value: Object.fromEntries(entries) };
  }
  return { ok: true, value };
}

/**
 * Reads the undo actions back out of a handler compileUndoHandler made, so the builder can show
 * and edit them (REQ-583 part two). The handler must be exactly a chain of check, optional
 * approval and undo per node, as compiled; anything else was edited by hand and is refused, so
 * saving undos never overwrites someone's own handler. An approval with the default message
 * reads back as none, since compiling adds it again wherever the undo's type needs it.
 */
export function readUndoHandler(handler: UndoHandlerInput): UndoHandlerRead {
  const refuse = (nodeId?: string): UndoHandlerRead =>
    nodeId === undefined
      ? { ok: false, reason: 'not_compiled' }
      : { ok: false, reason: 'not_compiled', nodeId };
  if (handler.trigger.type !== 'on_failure') return refuse();
  const byId = new Map(handler.nodes.map((n) => [n.id, n]));
  const used = new Set<string>();
  const undos: Record<string, UndoAction> = {};
  let at: string | null = handler.entry;
  while (at !== null) {
    const check = byId.get(at);
    if (check === undefined || used.has(at)) return refuse(at);
    used.add(at);
    const p = check.params ?? {};
    const right = p['right'];
    if (
      check.type !== 'condition' ||
      p['left'] !== `{{${FAILED}.succeeded_nodes}}` ||
      p['op'] !== 'contains' ||
      typeof right !== 'string' ||
      Object.keys(p).length !== 3
    ) {
      return refuse(at);
    }
    let nodeId: unknown;
    try {
      nodeId = JSON.parse(right);
    } catch {
      return refuse(at);
    }
    if (
      typeof nodeId !== 'string' ||
      right !== JSON.stringify(nodeId) ||
      Object.hasOwn(undos, nodeId)
    ) {
      return refuse(at);
    }
    const names = undoNodeIds(nodeId);
    if (check.id !== names.check) return refuse(at);
    let approval: UndoAction['approval'];
    let actionId = check.on_true;
    if (actionId === names.approval) {
      const gate = byId.get(names.approval);
      const message = gate?.params?.['message'];
      if (
        gate === undefined ||
        gate.type !== 'approval' ||
        gate.next !== names.action ||
        typeof message !== 'string' ||
        Object.keys(gate.params ?? {}).length !== 1
      ) {
        return refuse(names.approval);
      }
      used.add(names.approval);
      if (message !== defaultApproval(nodeId)) {
        const back = fromHandlerTemplate(message);
        if (!back.ok) return refuse(names.approval);
        approval = { message: back.text };
      }
      actionId = gate.next;
    }
    if (actionId !== names.action) return refuse(at);
    const action = byId.get(names.action);
    if (action === undefined || used.has(names.action)) return refuse(names.action);
    used.add(names.action);
    const params: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(action.params ?? {})) {
      const back = unwrite(v);
      if (!back.ok) return refuse(names.action);
      params[k] = back.value;
    }
    if (action.next !== check.on_false) return refuse(names.action);
    const next = action.next ?? null;
    undos[nodeId] = {
      type: action.type,
      params,
      ...(approval === undefined ? {} : { approval }),
    };
    at = next;
  }
  if (used.size !== handler.nodes.length) return refuse();
  return Object.keys(undos).length === 0 ? refuse() : { ok: true, undos };
}
