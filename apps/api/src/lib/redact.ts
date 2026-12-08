import { CREDENTIAL_HEADER, REDACTED, type RedactedDefinition } from '@relay/contract';
import type { WorkflowDefinition } from '@relay/engine';

type NodeDef = WorkflowDefinition['nodes'][number];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** A `headers` object with every credential value replaced; anything else is returned as is. */
function redactHeaders(headers: unknown): unknown {
  if (!isRecord(headers)) return headers;
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = CREDENTIAL_HEADER.test(name) ? REDACTED : value;
  }
  return out;
}

// http_request's `headers`, and a call_operation's spec `header` params (REQ-494).
const HEADER_GROUPS = ['headers', 'header'] as const;

/** Params or a resolved input with credential headers redacted (REQ-045). */
export function redactHeadersIn(input: unknown): unknown {
  if (!isRecord(input) || !HEADER_GROUPS.some((g) => g in input)) return input;
  const out: Record<string, unknown> = { ...input };
  for (const group of HEADER_GROUPS) {
    if (group in input) out[group] = redactHeaders(input[group]);
  }
  return out;
}

/**
 * The definition as every response shows it: `trigger.secret` and credential headers in node
 * params replaced (REQ-045). Copies into the contract's mutable shape, so the stored record
 * stays frozen.
 */
export function redactDefinition(def: WorkflowDefinition): RedactedDefinition {
  const { secret, ...trigger } = def.trigger;
  return {
    ...def,
    trigger: secret === undefined ? { ...trigger } : { ...trigger, secret: REDACTED },
    limits: { ...def.limits },
    nodes: def.nodes.map((n) => {
      if (n.params === undefined) return { ...n };
      const params = redactHeadersIn(n.params);
      return { ...n, params: isRecord(params) ? params : { ...n.params } };
    }),
  };
}

export type RestoreOutcome =
  | { readonly ok: true; readonly definition: WorkflowDefinition }
  | { readonly ok: false; readonly path: string; readonly reason: string };

/** The stored value of a header, matched by name case-insensitively, as HTTP does. */
function storedHeader(headers: unknown, name: string): unknown {
  if (!isRecord(headers)) return undefined;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === lower) return v;
  return undefined;
}

/**
 * A credential is only kept for the destination it was given for: the same node id, type,
 * method and URL as stored. Anything else would let an edit send a stored token somewhere new.
 */
function sameDestination(node: NodeDef, before: NodeDef | undefined): boolean {
  if (before === undefined || before.type !== node.type) return false;
  // A call_operation's destination is its pinned operation (REQ-494).
  return ['method', 'url', 'integration', 'version', 'operation'].every(
    (key) => node.params?.[key] === before.params?.[key],
  );
}

/**
 * A `PUT` of a definition read back from a GET carries `[Redacted]` where secrets were. Such a
 * value means "keep the stored one" (D-132):
 * - `trigger.secret`, kept from the stored trigger;
 * - a credential header, kept only when its node has the same id, type, method and URL as the
 *   stored node, so a stored token can never follow an edited URL.
 * The placeholder with nothing that qualifies behind it is refused, so the literal `[Redacted]`
 * can never become a secret.
 */
export function restoreRedacted(
  incoming: WorkflowDefinition,
  stored: WorkflowDefinition | null,
): RestoreOutcome {
  let trigger = incoming.trigger;
  if (trigger.secret === REDACTED) {
    const kept = stored?.trigger.secret;
    if (kept === undefined) {
      return { ok: false, path: 'body.trigger.secret', reason: 'nothing stored to keep' };
    }
    trigger = { ...trigger, secret: kept };
  }
  const nodes: NodeDef[] = [];
  for (const [i, incomingNode] of incoming.nodes.entries()) {
    let node = incomingNode;
    for (const group of HEADER_GROUPS) {
      const outcome = restoreGroup(node, group, i, stored);
      if (!outcome.ok) return outcome;
      node = outcome.node;
    }
    nodes.push(node);
  }
  return { ok: true, definition: { ...incoming, trigger, nodes } };
}

function restoreGroup(
  node: NodeDef,
  group: (typeof HEADER_GROUPS)[number],
  i: number,
  stored: WorkflowDefinition | null,
): { readonly ok: true; readonly node: NodeDef } | (RestoreOutcome & { readonly ok: false }) {
  const headers = node.params?.[group];
  if (!isRecord(headers) || !Object.values(headers).includes(REDACTED)) {
    return { ok: true, node };
  }
  const before = stored?.nodes.find((n) => n.id === node.id);
  const destination = sameDestination(node, before);
  const restored: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== REDACTED) {
      restored[name] = value;
      continue;
    }
    const path = `body.nodes.${String(i)}.params.${group}.${name}`;
    if (!CREDENTIAL_HEADER.test(name)) {
      return { ok: false, path, reason: 'not a credential header' };
    }
    if (!destination) {
      return {
        ok: false,
        path,
        reason: 'the node, its method or its URL changed; send the value',
      };
    }
    const kept = storedHeader(before?.params?.[group], name);
    if (kept === undefined) return { ok: false, path, reason: 'nothing stored to keep' };
    restored[name] = kept;
  }
  return { ok: true, node: { ...node, params: { ...node.params, [group]: restored } } };
}

const nodesOf = (def: Record<string, unknown>): unknown[] =>
  Array.isArray(def['nodes']) ? def['nodes'] : [];

/**
 * A builder draft as responses show it (REQ-314): the same fields as `redactDefinition`, read
 * loosely because a draft may be half built.
 */
export function redactDraftDefinition(def: Record<string, unknown>): Record<string, unknown> {
  const trigger = def['trigger'];
  return {
    ...def,
    ...(isRecord(trigger) && trigger['secret'] !== undefined
      ? { trigger: { ...trigger, secret: REDACTED } }
      : {}),
    ...(Array.isArray(def['nodes'])
      ? {
          nodes: nodesOf(def).map((n) =>
            isRecord(n) && isRecord(n['params'])
              ? { ...n, params: redactHeadersIn(n['params']) }
              : n,
          ),
        }
      : {}),
  };
}

/**
 * A draft save that sends `[Redacted]` back keeps the value the previous draft held there, so a
 * secret typed into the builder survives a reload before commit. A credential header is kept
 * under the same rule as `restoreRedacted`: same node id, type, method and URL as the previous
 * draft's node, and a credential header name, matched case-insensitively. Anything still
 * `[Redacted]` is left for commit, which restores it from the stored workflow or refuses.
 */
export function keepDraftSecrets(
  next: Record<string, unknown>,
  prev: unknown,
): Record<string, unknown> {
  if (!isRecord(prev)) return next;
  let out = next;
  const trigger = next['trigger'];
  const prevTrigger = prev['trigger'];
  if (
    isRecord(trigger) &&
    trigger['secret'] === REDACTED &&
    isRecord(prevTrigger) &&
    typeof prevTrigger['secret'] === 'string' &&
    prevTrigger['secret'] !== REDACTED
  ) {
    out = { ...out, trigger: { ...trigger, secret: prevTrigger['secret'] } };
  }
  const prevNodes = new Map<string, Record<string, unknown>>();
  for (const n of nodesOf(prev)) {
    if (isRecord(n) && typeof n['id'] === 'string') prevNodes.set(n['id'], n);
  }
  if (prevNodes.size === 0 || !Array.isArray(next['nodes'])) return out;
  return {
    ...out,
    nodes: nodesOf(next).map((n) => {
      if (!isRecord(n) || typeof n['id'] !== 'string' || !isRecord(n['params'])) return n;
      const params = n['params'];
      const headers = params['headers'];
      const before = prevNodes.get(n['id']);
      if (!isRecord(headers) || before === undefined || !isRecord(before['params'])) return n;
      const beforeParams = before['params'];
      const destination =
        before['type'] === n['type'] &&
        beforeParams['method'] === params['method'] &&
        beforeParams['url'] === params['url'];
      if (!destination) return n;
      const kept = Object.fromEntries(
        Object.entries(headers).map(([name, v]) => {
          if (v !== REDACTED || !CREDENTIAL_HEADER.test(name)) return [name, v];
          const old = storedHeader(beforeParams['headers'], name);
          return [name, old === undefined || old === REDACTED ? v : old];
        }),
      );
      return { ...n, params: { ...params, headers: kept } };
    }),
  };
}
