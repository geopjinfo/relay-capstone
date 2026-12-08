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
      readonly reason: 'no_undos' | 'unknown_node' | 'unreachable_node' | 'bad_id';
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
    if (Object.keys(value).length === 1 && '$secret' in value) return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewrite(v)]));
  }
  return value;
}

/** Depth-first from the entry, each node at its first visit: the order a run can reach them. */
function reachOrder(source: PatternDefinition): string[] {
  const byId = new Map(source.nodes.map((n) => [n.id, n]));
  const seen = new Set<string>();
  const order: string[] = [];
  const stack = [source.entry];
  while (stack.length > 0) {
    const id = stack.pop();
    if (id === undefined || seen.has(id)) continue;
    const node = byId.get(id);
    if (node === undefined) continue;
    seen.add(id);
    order.push(id);
    // Pushed in reverse so `next` is visited before the branches, as a reader would list them.
    for (const edge of [...EDGES].reverse()) {
      const to = node[edge];
      if (typeof to === 'string' && !seen.has(to)) stack.push(to);
    }
  }
  return order;
}

/**
 * Compiles the undo actions of `source`'s nodes into one failure handler. Each undoable node gets
 * a check on `failed_run.succeeded_nodes`, then its undo (behind an approval when asked for or
 * when its type needs one), and the checks run in the reverse of the order the source can reach
 * the nodes, so the newest work is undone first. A node that never succeeded is skipped.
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
    if (!SEGMENT.test(id)) return { ok: false, reason: 'bad_id', nodeId: id };
  }
  const reach = reachOrder(source);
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
              ? `Undo ${id} of failed run {{${FAILED}.id}}?`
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
