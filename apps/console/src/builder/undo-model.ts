import type { WorkflowDefinition } from '@relay/contract';
import {
  compileUndoHandler,
  readUndoHandler,
  type UndoAction,
  type UndoHandlerDefinition,
  type UndoHandlerInput,
} from '@relay/contract/undo-handler';

// Undo actions in the builder (REQ-583 part two, D-1690). The undos live in the compiled handler
// workflow itself, read back with readUndoHandler, so there is one copy and nothing new to store.

/** The longest workflow id `on_failure` may name. */
const WORKFLOW_ID_MAX = 100;
const SUFFIX = '_undo';

/** The handler's id for a source, or null when the source id leaves no room for the suffix. */
export function handlerIdFor(sourceId: string): string | null {
  const id = `${sourceId}${SUFFIX}`;
  return id.length > WORKFLOW_ID_MAX ? null : id;
}

/** The handler workflow as read: null when no workflow has its id. */
export type HandlerRead =
  | { readonly kind: 'loading' | 'failed' }
  | { readonly kind: 'loaded'; readonly workflow: StoredHandler | null };

export interface StoredHandler {
  readonly definition: UndoHandlerInput & { readonly limits?: unknown };
  /** False while the stored definition is a draft that triggers don't run yet. */
  readonly published: boolean;
}

/** The catalog's requires_approval by type, or null while the catalog loads. */
export type RequiresApproval = ((type: string) => boolean) | null;

/** JSON with object keys sorted: jsonb hands definitions back in its own key order. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}

// The parts that run; the name follows the source's and the api may add fields such as a
// description, so neither counts as a change.
const shape = (d: UndoHandlerInput & { readonly limits?: unknown }): string =>
  canonical({ trigger: d.trigger, entry: d.entry, limits: d.limits, nodes: d.nodes });

export type UndoMode =
  | { readonly kind: 'off' | 'loading' | 'failed' }
  /** Another workflow handles failures; undos would replace it, so none are offered. */
  | { readonly kind: 'other'; readonly handlerId: string }
  /** A workflow with the handler's id that compileUndoHandler didn't write. */
  | { readonly kind: 'edited'; readonly handlerId: string }
  | {
      readonly kind: 'ours';
      readonly handlerId: string;
      /** The undos in force: the handler's, while the source routes failures to it. */
      readonly saved: Readonly<Record<string, UndoAction>>;
      readonly handler: StoredHandler | null;
    };

/**
 * What the builder may do about undos for this source, given its flags and the handler read.
 * `saved` is the source as last saved and `present` the edit. A handler counts as ours only when
 * compiling its read-back undos against either gives it back, so a hand edit that still reads
 * back (a reordered chain, a template reaching outside failed_run) is left alone, while a
 * handler just written from the edit, ahead of the source's own save, stays ours.
 */
export function undoModeOf(
  saved: WorkflowDefinition,
  present: WorkflowDefinition,
  failureRouting: boolean,
  handler: HandlerRead,
  requiresApproval: RequiresApproval,
): UndoMode {
  const handlerId = handlerIdFor(saved.id);
  if (!failureRouting || handlerId === null) return { kind: 'off' };
  const routedTo = present.on_failure?.workflow_id;
  if (routedTo !== undefined && routedTo !== handlerId)
    return { kind: 'other', handlerId: routedTo };
  if (handler.kind !== 'loaded') return { kind: handler.kind };
  if (requiresApproval === null) return { kind: 'loading' };
  if (handler.workflow === null) return { kind: 'ours', handlerId, saved: {}, handler: null };
  const stored = handler.workflow.definition;
  const read = readUndoHandler(stored);
  if (!read.ok) return { kind: 'edited', handlerId };
  const gives = (source: WorkflowDefinition): boolean => {
    const again = compileUndoHandler(source, read.undos, { id: handlerId, requiresApproval });
    return again.ok && shape(again.definition) === shape(stored);
  };
  // What runs is the saved source: its undos are in force only while it routes to the handler.
  // The edit's on_failure to our handler is derived from the undos, so it isn't consulted. An idle
  // handler in the compiled shape may name steps since deleted; nothing runs it, so it's ours to
  // overwrite.
  if (saved.on_failure?.workflow_id !== handlerId) {
    return { kind: 'ours', handlerId, saved: {}, handler: handler.workflow };
  }
  if (!gives(saved) && !gives(present)) return { kind: 'edited', handlerId };
  return { kind: 'ours', handlerId, saved: read.undos, handler: handler.workflow };
}

/**
 * The source with `on_failure` naming the handler while it has undos, and without it once none
 * are left. Another handler is left alone. An unchanged definition is returned as is.
 */
export function withUndoRouting(
  definition: WorkflowDefinition,
  handlerId: string,
  hasUndos: boolean,
): WorkflowDefinition {
  const routedTo = definition.on_failure?.workflow_id;
  if (hasUndos) {
    return routedTo === handlerId
      ? definition
      : { ...definition, on_failure: { workflow_id: handlerId } };
  }
  if (routedTo !== handlerId) return definition;
  const cleared = { ...definition };
  delete cleared.on_failure;
  return cleared;
}

export type UndoSave =
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'refused'; readonly message: string }
  | {
      readonly kind: 'save';
      /** none: the stored draft already matches and only needs publishing. */
      readonly write: 'create' | 'update' | 'none';
      readonly handler: WorkflowDefinition;
      /** Stable across renders, so a retry can tell what already went out. */
      readonly key: string;
    };

/** The compiled handler in the shape the api's create and update take. */
function asWorkflow(h: UndoHandlerDefinition): WorkflowDefinition {
  return {
    id: h.id,
    name: h.name,
    trigger: h.trigger,
    entry: h.entry,
    limits: h.limits,
    nodes: h.nodes.map((n) => ({
      id: n.id,
      type: n.type,
      ...(n.params === undefined ? {} : { params: { ...n.params } }),
      ...(n.next === undefined ? {} : { next: n.next }),
      ...(n.on_true === undefined ? {} : { on_true: n.on_true }),
      ...(n.on_false === undefined ? {} : { on_false: n.on_false }),
    })),
  };
}

const REFUSAL: Record<string, string> = {
  unknown_node: 'that step is no longer in the workflow',
  unreachable_node: 'no path from the start reaches that step',
  bad_id: 'its id holds a character a template can’t name',
  id_collision: 'another step’s id clashes with the steps the undo adds',
};

/** What saving the undos needs: the handler to create or update, or nothing. */
export function undoSaveOf(
  source: WorkflowDefinition,
  undos: Readonly<Record<string, UndoAction>>,
  handlerId: string,
  requiresApproval: (type: string) => boolean,
  saved: StoredHandler | null,
): UndoSave {
  // With none left the source stops routing to the handler; the idle handler stays as it was.
  if (Object.keys(undos).length === 0) return { kind: 'unchanged' };
  const silent = Object.entries(undos).find(([, u]) => u.approval?.message.trim() === '');
  if (silent !== undefined) {
    return {
      kind: 'refused',
      message: `The undo of ${silent[0]} can’t be saved: its approval needs a message for the person asked.`,
    };
  }
  const res = compileUndoHandler(source, undos, {
    id: handlerId,
    name: `Undo ${source.name}`,
    requiresApproval,
  });
  if (!res.ok) {
    const why = REFUSAL[res.reason] ?? 'it doesn’t compile';
    return {
      kind: 'refused',
      message: `The undo of ${res.nodeId ?? 'a step'} can’t be saved: ${why}.`,
    };
  }
  const key = shape(res.definition);
  const handler = asWorkflow(res.definition);
  if (saved === null) return { kind: 'save', write: 'create', handler, key };
  if (shape(saved.definition) !== key) return { kind: 'save', write: 'update', handler, key };
  return saved.published ? { kind: 'unchanged' } : { kind: 'save', write: 'none', handler, key };
}
