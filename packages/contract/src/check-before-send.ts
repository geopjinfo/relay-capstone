// The check-before-send pattern (REQ-481, D-1542). Plain TypeScript with no schema library, so the
// builder chunk can import it as it does the idempotency badge. The pattern is ordinary nodes: a
// GET lookup, then a condition that sends only when the lookup found nothing, so no engine change.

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
      readonly reason: 'not_a_send' | 'already_checked' | 'id_taken' | 'bad_field';
    };

const EDGES = ['next', 'on_true', 'on_false'] as const;
// The engine's template path grammar after `nodes.<id>.output.`; anything else wouldn't resolve.
const FIELD = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
const LOOKUP_REF = /\{\{\s*nodes\.([A-Za-z0-9_-]+)\.output(?:\.[A-Za-z0-9_.-]+)?\s*\}\}/g;

const methodOf = (node: PatternNode): unknown => node.params?.['method'];

/** A request that changes something: every side effect but an HTTP GET, which is a read. */
export function isSendNode(node: PatternNode): boolean {
  if (node.type === 'http_request') return methodOf(node) !== 'GET';
  return node.type === 'notify' || node.type === 'order_action';
}

const isLookup = (node: PatternNode | undefined): boolean =>
  node?.type === 'http_request' && methodOf(node) === 'GET';

function lookupsReferenced(condition: PatternNode): string[] {
  const texts = [condition.params?.['left'], condition.params?.['right']].filter(
    (t): t is string => typeof t === 'string',
  );
  return texts.flatMap((t) => [...t.matchAll(LOOKUP_REF)].map((m) => m[1] ?? ''));
}

/**
 * Whether every way into the send passes a condition on a GET lookup's output that leads to the
 * send on one branch only. That shape skips the send when the lookup says it already happened.
 * It is best effort (D-1542): a step resumed in `dispatching` after a crash sends without asking
 * again, so this narrows the window across runs, it never proves zero duplicates.
 */
export function isCheckedFirst(def: PatternDefinition, sendId: string): boolean {
  if (def.entry === sendId) return false;
  const byId = new Map(def.nodes.map((n) => [n.id, n]));
  const into = def.nodes.filter((n) => EDGES.some((e) => n[e] === sendId));
  if (into.length === 0) return false;
  return into.every(
    (n) =>
      n.type === 'condition' &&
      n.next == null &&
      (n.on_true === sendId) !== (n.on_false === sendId) &&
      lookupsReferenced(n).some((id) => id !== sendId && isLookup(byId.get(id))),
  );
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
