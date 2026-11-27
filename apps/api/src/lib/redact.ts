import { REDACTED, type RedactedDefinition } from '@relay/contract';
import type { WorkflowDefinition } from '@relay/engine';

// Header names whose values are credentials, matched case-insensitively. The same list as the
// worker's stored-input redaction (apps/worker/src/services/redact-input.ts, SAD 7 and 11).
const SECRET_HEADER =
  /^(authorization|proxy-authorization|cookie|x-relay-secret|x-api-key|api-key)$/i;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** A `headers` object with every credential value replaced; anything else is returned as is. */
function redactHeaders(headers: unknown): unknown {
  if (!isRecord(headers)) return headers;
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = SECRET_HEADER.test(name) ? REDACTED : value;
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
  | { readonly ok: false; readonly path: string };

/**
 * A `PUT` of a definition read back from a GET carries `[Redacted]` where secrets were. Each such
 * value means "keep the stored one": `trigger.secret`, and a credential header of a node with
 * the same id. A placeholder with nothing stored behind it is refused, so the literal string
 * `[Redacted]` can never become a secret (D-132).
 */
export function restoreRedacted(
  incoming: WorkflowDefinition,
  stored: WorkflowDefinition | null,
): RestoreOutcome {
  let trigger = incoming.trigger;
  if (trigger.secret === REDACTED) {
    const kept = stored?.trigger.secret;
    if (kept === undefined) return { ok: false, path: 'body.trigger.secret' };
    trigger = { ...trigger, secret: kept };
  }
  const nodes: WorkflowDefinition['nodes'][number][] = [];
  for (const [i, node] of incoming.nodes.entries()) {
    const headers = node.params?.['headers'];
    if (!isRecord(headers) || !Object.values(headers).includes(REDACTED)) {
      nodes.push(node);
      continue;
    }
    const before = stored?.nodes.find((n) => n.id === node.id)?.params?.['headers'];
    const restored: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(headers)) {
      if (value !== REDACTED) {
        restored[name] = value;
        continue;
      }
      const kept = isRecord(before) ? before[name] : undefined;
      if (!SECRET_HEADER.test(name) || kept === undefined) {
        return { ok: false, path: `body.nodes.${String(i)}.params.headers.${name}` };
      }
      restored[name] = kept;
    }
    nodes.push({ ...node, params: { ...node.params, headers: restored } });
  }
  return { ok: true, definition: { ...incoming, trigger, nodes } };
}
