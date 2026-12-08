// The check-before-send pattern (REQ-481, D-1542). Plain TypeScript with no schema library, so the
// builder chunk can import it as it does the idempotency badge. The pattern is ordinary nodes: a
// GET lookup, then a condition that sends only when the lookup found nothing, so no engine change.

import { SIDE_EFFECT_NODE_TYPES } from './idempotency.js';

/** The node shape the pattern reads and writes; a parsed workflow definition's nodes fit it. */
export interface PatternNode {
  readonly id: string;
  readonly type: string;
  readonly params?: Readonly<Record<string, unknown>> | undefined;
  next?: string | null | undefined;
  on_true?: string | null | undefined;
  on_false?: string | null | undefined;
}

export interface PatternDefinition {
  readonly entry: string;
  readonly nodes: readonly PatternNode[];
}

export const CHECK_FIRST_OPS = ['equals', 'not_equals', 'greater_than', 'less_than'] as const;
export type CheckFirstOp = (typeof CHECK_FIRST_OPS)[number];

/**
 * The lookup that asks the target whether the send already happened. `field` is a dotted path in
 * the lookup's output that is there whether or not something was found (`body.count`), and the
 * send runs when `field op value` holds, such as `body.count equals 0`.
 */
export interface CheckFirstLookup {
  readonly url: string;
  readonly headers?: Readonly<Record<string, unknown>>;
  readonly field: string;
  readonly op: CheckFirstOp;
  readonly value: string;
}

/** The definition with its nodes replaced; every other field is the caller's, unchanged. */
export type WithNodes<D extends PatternDefinition> = Omit<D, 'entry' | 'nodes'> & {
  readonly entry: string;
  readonly nodes: readonly PatternNode[];
};

export type CheckFirstResult<D extends PatternDefinition> =
  | {
      readonly ok: true;
      readonly definition: WithNodes<D>;
      readonly lookupId: string;
      readonly checkId: string;
    }
  | {
      readonly ok: false;
      readonly reason:
        'not_a_send' | 'already_checked' | 'id_taken' | 'bad_id' | 'self_loop' | 'bad_field';
    };

const EDGES = ['next', 'on_true', 'on_false'] as const;
// The engine's template path segments (resolve.ts): no whitespace, dots, braces or brackets. A
// node id outside them can't be named in a template, and a field must be dotted segments.
const SEGMENT = /^[^\s.{}[\]]+$/;
const FIELD = /^[^\s.{}[\]]+(?:\.[^\s.{}[\]]+)*$/;
const LOOKUP_REF = /\{\{\s*nodes\.([^\s.{}[\]]+)\.output(?:\.[^\s.{}[\]]+)*\s*\}\}/g;

const methodOf = (node: PatternNode): unknown => node.params?.['method'];

/** A request that changes something: every side effect but an HTTP GET, which is a read. */
export function isSendNode(node: PatternNode): boolean {
  if (!SIDE_EFFECT_NODE_TYPES.includes(node.type)) return false;
  return node.type !== 'http_request' || methodOf(node) !== 'GET';
}

const isLookup = (node: PatternNode | undefined): boolean =>
  node?.type === 'http_request' && methodOf(node) === 'GET';

function lookupsReferenced(condition: PatternNode): string[] {
  const texts = [condition.params?.['left'], condition.params?.['right']].filter(
    (t): t is string => typeof t === 'string',
  );
  return texts.flatMap((t) => [...t.matchAll(LOOKUP_REF)].map((m) => m[1] ?? ''));
}

const edgesInto = (def: PatternDefinition, id: string): PatternNode[] =>
  def.nodes.filter((n) => EDGES.some((e) => n[e] === id));

/**
 * Whether every way into the send passes a condition that leads to the send on one branch only,
 * and every way into that condition is a GET lookup the condition reads, straight before it. So
 * the condition always reads a fresh answer, never one left from an earlier pass of a loop. It is
 * best effort (D-1542): a step resumed in `dispatching` after a crash sends without asking again,
 * and nothing proves the lookup asks about this send, so it never proves zero duplicates.
 */
export function isCheckedFirst(def: PatternDefinition, sendId: string): boolean {
  if (def.entry === sendId) return false;
  const into = edgesInto(def, sendId);
  if (into.length === 0) return false;
  return into.every((c) => {
    if (c.type !== 'condition' || c.next != null) return false;
    if ((c.on_true === sendId) === (c.on_false === sendId)) return false;
    if (def.entry === c.id) return false;
    const read = new Set(lookupsReferenced(c));
    const feeders = edgesInto(def, c.id);
    return (
      feeders.length > 0 &&
      feeders.every((l) => l.id !== sendId && read.has(l.id) && isLookup(l) && l.next === c.id)
    );
  });
}

function freeId(taken: ReadonlySet<string>, wanted: string): string | null {
  return taken.has(wanted) ? null : wanted;
}

/**
 * Puts a lookup and a condition in front of a send: every edge into the send (and the entry) now
 * goes to the lookup, the condition sends when `field op value` holds and otherwise goes where the
 * send would have gone. New nodes are `<send>_lookup` and `<send>_check`, placed just before it.
 */
export function addCheckFirst<D extends PatternDefinition>(
  def: D,
  sendId: string,
  lookup: CheckFirstLookup,
): CheckFirstResult<D> {
  const index = def.nodes.findIndex((n) => n.id === sendId);
  const send = def.nodes[index];
  if (send === undefined || !isSendNode(send)) return { ok: false, reason: 'not_a_send' };
  if (isCheckedFirst(def, sendId)) return { ok: false, reason: 'already_checked' };
  if (!SEGMENT.test(sendId)) return { ok: false, reason: 'bad_id' };
  // After the check, "already sent" goes where the send goes, which here is the check again.
  if (send.next === sendId) return { ok: false, reason: 'self_loop' };
  if (!FIELD.test(lookup.field)) return { ok: false, reason: 'bad_field' };
  const taken = new Set(def.nodes.map((n) => n.id));
  const lookupId = freeId(taken, `${sendId}_lookup`);
  const checkId = freeId(taken, `${sendId}_check`);
  if (lookupId === null || checkId === null) return { ok: false, reason: 'id_taken' };

  const repoint = (node: PatternNode): PatternNode => {
    const moved = { ...node };
    for (const edge of EDGES) if (node[edge] === sendId) moved[edge] = lookupId;
    return moved;
  };
  const lookupNode: PatternNode = {
    id: lookupId,
    type: 'http_request',
    params: {
      method: 'GET',
      url: lookup.url,
      ...(lookup.headers === undefined ? {} : { headers: lookup.headers }),
    },
    next: checkId,
  };
  const checkNode: PatternNode = {
    id: checkId,
    type: 'condition',
    params: {
      left: `{{nodes.${lookupId}.output.${lookup.field}}}`,
      op: lookup.op,
      right: lookup.value,
    },
    on_true: sendId,
    on_false: send.next ?? null,
  };
  const nodes = def.nodes.map(repoint);
  nodes.splice(index, 0, lookupNode, checkNode);
  return {
    ok: true,
    definition: { ...def, entry: def.entry === sendId ? lookupId : def.entry, nodes },
    lookupId,
    checkId,
  };
}
