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
              ? `Undo ${id} of failed run {{${FAILED}.id}}? Rejecting stops the undos still to run.`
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
