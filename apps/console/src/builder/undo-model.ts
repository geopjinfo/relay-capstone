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
  | { readonly kind: 'loaded'; readonly workflow: UndoHandlerInput | null };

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
      readonly handler: UndoHandlerInput | null;
    };

/** What the builder may do about undos for this source, given its flags and the handler read. */
export function undoModeOf(
  source: WorkflowDefinition,
  failureRouting: boolean,
  handler: HandlerRead,
): UndoMode {
  const handlerId = handlerIdFor(source.id);
  if (!failureRouting || handlerId === null) return { kind: 'off' };
  const routedTo = source.on_failure?.workflow_id;
  if (routedTo !== undefined && routedTo !== handlerId)
    return { kind: 'other', handlerId: routedTo };
  if (handler.kind !== 'loaded') return { kind: handler.kind };
  if (handler.workflow === null) return { kind: 'ours', handlerId, saved: {}, handler: null };
  const read = readUndoHandler(handler.workflow);
  if (!read.ok) return { kind: 'edited', handlerId };
  return {
    kind: 'ours',
    handlerId,
    // A handler the source doesn't route to is idle; its undos aren't in force.
    saved: routedTo === handlerId ? read.undos : {},
    handler: handler.workflow,
  };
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
  | { readonly kind: 'save'; readonly create: boolean; readonly handler: WorkflowDefinition };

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

// The parts publish reads; the api may add fields such as a description.
const shape = (d: UndoHandlerInput & { readonly limits?: unknown }): string =>
  JSON.stringify({ trigger: d.trigger, entry: d.entry, limits: d.limits, nodes: d.nodes });

/** What saving the undos needs: the handler to create or update, or nothing. */
export function undoSaveOf(
  source: WorkflowDefinition,
  undos: Readonly<Record<string, UndoAction>>,
  handlerId: string,
  requiresApproval: (type: string) => boolean,
  saved: UndoHandlerInput | null,
): UndoSave {
  // With none left the source stops routing to the handler; the idle handler stays as it was.
  if (Object.keys(undos).length === 0) return { kind: 'unchanged' };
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
  if (saved !== null && shape(saved) === shape(res.definition)) return { kind: 'unchanged' };
  return { kind: 'save', create: saved === null, handler: asWorkflow(res.definition) };
}
