import { CREDENTIAL_HEADER, REDACTED, type RedactedDefinition } from '@relay/contract';
import { isSecretRef, type WorkflowDefinition } from '@relay/engine';

type NodeDef = WorkflowDefinition['nodes'][number];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** A `headers` object with every credential value replaced; anything else is returned as is. */
function redactHeaders(headers: unknown): unknown {
  if (!isRecord(headers)) return headers;
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    // A `{"$secret": "NAME"}` reference names a secret and holds no value, so it stays readable.
    out[name] = CREDENTIAL_HEADER.test(name) && !isSecretRef(value) ? REDACTED : value;
  }
  return out;
}

/** Params or a resolved input with credential headers redacted (REQ-045). */
export function redactHeadersIn(input: unknown): unknown {
  if (!isRecord(input) || !('headers' in input)) return input;
  return { ...input, headers: redactHeaders(input['headers']) };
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
  return (
    node.params?.['method'] === before.params?.['method'] &&
    node.params?.['url'] === before.params?.['url']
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
  for (const [i, node] of incoming.nodes.entries()) {
    const headers = node.params?.['headers'];
    if (!isRecord(headers) || !Object.values(headers).includes(REDACTED)) {
      nodes.push(node);
      continue;
    }
    const before = stored?.nodes.find((n) => n.id === node.id);
    const destination = sameDestination(node, before);
    const restored: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(headers)) {
      if (value !== REDACTED) {
        restored[name] = value;
        continue;
      }
      const path = `body.nodes.${String(i)}.params.headers.${name}`;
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
      const kept = storedHeader(before?.params?.['headers'], name);
      if (kept === undefined) return { ok: false, path, reason: 'nothing stored to keep' };
      restored[name] = kept;
    }
    nodes.push({ ...node, params: { ...node.params, headers: restored } });
  }
  return { ok: true, definition: { ...incoming, trigger, nodes } };
}
