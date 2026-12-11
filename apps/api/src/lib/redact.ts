import { isJsonObject } from '@relay/engine';
import { CREDENTIAL_HEADER, REDACTED, type RedactedDefinition } from '@relay/contract';
import type { WorkflowDefinition } from '@relay/engine';

type NodeDef = WorkflowDefinition['nodes'][number];

/** A `headers` object with every credential value replaced; anything else is returned as is. */
function redactHeaders(headers: unknown): unknown {
  if (!isJsonObject(headers)) return headers;
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = CREDENTIAL_HEADER.test(name) ? REDACTED : value;
  }
  return out;
}

// http_request's `headers`, and a call_operation's spec `header` params (REQ-494).
const HEADER_GROUPS: readonly string[] = ['headers', 'header'];
const isHeaderGroup = (key: string): boolean => HEADER_GROUPS.includes(key);

/** What a node sends to: its method and URL, or a call_operation's pinned operation (REQ-494). */
const DESTINATION_KEYS = ['method', 'url', 'integration', 'version', 'operation'] as const;

/** Past this depth a params subtree is hidden whole on reads and can't carry `[Redacted]` on writes. */
const MAX_DEPTH = 64;

/**
 * Params or a resolved input with credential headers redacted (REQ-045), at any depth: an
 * http_request's `headers`, a call_operation's `header` params (REQ-494) and an agent tool's
 * `request.headers` (REQ-286) all go through the same name rule, whatever the node type.
 */
export function redactHeadersIn(input: unknown, depth = 0): unknown {
  // Fail closed: a header group this deep would otherwise go out unredacted.
  if (depth > MAX_DEPTH) return REDACTED;
  if (Array.isArray(input)) return input.map((v) => redactHeadersIn(v, depth + 1));
  if (!isJsonObject(input)) return input;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    out[key] =
      isHeaderGroup(key) && isJsonObject(value)
        ? redactHeaders(value)
        : redactHeadersIn(value, depth + 1);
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
      return { ...n, params: isJsonObject(params) ? params : { ...n.params } };
    }),
  };
}

export type RestoreOutcome =
  | { readonly ok: true; readonly definition: WorkflowDefinition }
  | { readonly ok: false; readonly path: string; readonly reason: string };

/** The stored value of a header, matched by name case-insensitively, as HTTP does. */
function storedHeader(headers: unknown, name: string): unknown {
  if (!isJsonObject(headers)) return undefined;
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
  return DESTINATION_KEYS.every((key) => node.params?.[key] === before.params?.[key]);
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
  for (const [i, node] of incoming.nodes.entries()) {
    if (node.params === undefined) {
      nodes.push(node);
      continue;
    }
    const before = stored?.nodes.find((n) => n.id === node.id);
    const outcome = restoreIn(node.params, before?.params, {
      sameNode: before !== undefined && before.type === node.type,
      topDestination: sameDestination(node, before),
      path: `body.nodes.${String(i)}.params`,
      lenient: false,
      depth: 0,
    });
    if (!outcome.ok) return outcome;
    nodes.push(isJsonObject(outcome.value) ? { ...node, params: outcome.value } : node);
  }
  return { ok: true, definition: { ...incoming, trigger, nodes } };
}

type Restored =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly path: string; readonly reason: string };

interface RestoreWalk {
  /** The stored node has the same id and type. */
  readonly sameNode: boolean;
  /** The node-level destination (method, URL or pinned operation) is unchanged. */
  readonly topDestination: boolean;
  readonly path: string;
  /** A draft save: leave a placeholder that can't be restored for commit to refuse. */
  readonly lenient: boolean;
  readonly depth: number;
}

/**
 * `[Redacted]` header values put back from the stored params at the same place, at any depth.
 * A nested group (an agent tool's `request.headers`) keeps its stored value only when the
 * object holding it has the same method and URL as the stored one, in the same node.
 */
function restoreIn(incoming: unknown, stored: unknown, walk: RestoreWalk): Restored {
  if (walk.depth > MAX_DEPTH) {
    if (walk.lenient || !JSON.stringify(incoming).includes(JSON.stringify(REDACTED))) {
      return { ok: true, value: incoming };
    }
    return { ok: false, path: walk.path, reason: 'nested too deep to keep a stored value' };
  }
  if (Array.isArray(incoming)) {
    const out: unknown[] = [];
    for (const [i, v] of incoming.entries()) {
      const r = restoreIn(v, Array.isArray(stored) ? stored[i] : undefined, {
        ...walk,
        path: `${walk.path}.${String(i)}`,
        depth: walk.depth + 1,
      });
      if (!r.ok) return r;
      out.push(r.value);
    }
    return { ok: true, value: out };
  }
  if (!isJsonObject(incoming)) return { ok: true, value: incoming };
  const before = isJsonObject(stored) ? stored : undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(incoming)) {
    const path = `${walk.path}.${key}`;
    if (isHeaderGroup(key) && isJsonObject(value)) {
      // Nested, the node's own destination must hold too, so a body-level group can't follow
      // an edited node URL.
      const destination =
        walk.topDestination &&
        (walk.depth === 0 ||
          (walk.sameNode &&
            before !== undefined &&
            before['method'] === incoming['method'] &&
            before['url'] === incoming['url']));
      const r = restoreHeaders(value, before?.[key], destination, path, walk.lenient);
      if (!r.ok) return r;
      out[key] = r.value;
      continue;
    }
    const r = restoreIn(value, before?.[key], { ...walk, path, depth: walk.depth + 1 });
    if (!r.ok) return r;
    out[key] = r.value;
  }
  return { ok: true, value: out };
}

function restoreHeaders(
  headers: Record<string, unknown>,
  stored: unknown,
  destination: boolean,
  at: string,
  lenient: boolean,
): Restored {
  if (!Object.values(headers).includes(REDACTED)) return { ok: true, value: headers };
  const restored: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== REDACTED) {
      restored[name] = value;
      continue;
    }
    const path = `${at}.${name}`;
    const kept = storedHeader(stored, name);
    let reason: string | null = null;
    if (!CREDENTIAL_HEADER.test(name)) reason = 'not a credential header';
    else if (!destination) reason = 'the node, its method or its URL changed; send the value';
    else if (kept === undefined || kept === REDACTED) reason = 'nothing stored to keep';
    if (reason === null) {
      restored[name] = kept;
    } else if (lenient) {
      restored[name] = value;
    } else {
      return { ok: false, path, reason };
    }
  }
  return { ok: true, value: restored };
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
    ...(isJsonObject(trigger) && trigger['secret'] !== undefined
      ? { trigger: { ...trigger, secret: REDACTED } }
      : {}),
    ...(Array.isArray(def['nodes'])
      ? {
          nodes: nodesOf(def).map((n) =>
            isJsonObject(n) && isJsonObject(n['params'])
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
  if (!isJsonObject(prev)) return next;
  let out = next;
  const trigger = next['trigger'];
  const prevTrigger = prev['trigger'];
  if (
    isJsonObject(trigger) &&
    trigger['secret'] === REDACTED &&
    isJsonObject(prevTrigger) &&
    typeof prevTrigger['secret'] === 'string' &&
    prevTrigger['secret'] !== REDACTED
  ) {
    out = { ...out, trigger: { ...trigger, secret: prevTrigger['secret'] } };
  }
  const prevNodes = new Map<string, Record<string, unknown>>();
  for (const n of nodesOf(prev)) {
    if (isJsonObject(n) && typeof n['id'] === 'string') prevNodes.set(n['id'], n);
  }
  if (prevNodes.size === 0 || !Array.isArray(next['nodes'])) return out;
  return {
    ...out,
    nodes: nodesOf(next).map((n) => {
      if (!isJsonObject(n) || typeof n['id'] !== 'string' || !isJsonObject(n['params'])) return n;
      const params = n['params'];
      const before = prevNodes.get(n['id']);
      if (before === undefined || !isJsonObject(before['params'])) return n;
      const beforeParams = before['params'];
      const sameNode = before['type'] === n['type'];
      const kept = restoreIn(params, beforeParams, {
        sameNode,
        topDestination: sameNode && DESTINATION_KEYS.every((k) => beforeParams[k] === params[k]),
        path: 'params',
        lenient: true,
        depth: 0,
      });
      return kept.ok && isJsonObject(kept.value) ? { ...n, params: kept.value } : n;
    }),
  };
}
