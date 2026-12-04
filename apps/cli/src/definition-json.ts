import { CREDENTIAL_HEADER, REDACTED } from '@relay/contract';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Object keys sorted at every depth; arrays keep their order. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!isRecord(value)) return value;
  const keys = Object.keys(value).sort();
  return Object.fromEntries(keys.map((k) => [k, sorted(value[k])]));
}

/** What `relay pull` writes, so a pull of the same version gives the same bytes (REQ-502). */
export function stableJson(value: unknown): string {
  return `${JSON.stringify(sorted(value), null, 2)}\n`;
}

const compact = (value: unknown): string => JSON.stringify(sorted(value));

/**
 * The file's secrets replaced as the api redacts a read (REQ-045): `trigger.secret` and
 * credential headers in node params. The server never returns a secret, so this is the only
 * fair comparison, and it keeps a local secret out of the printed diff.
 */
export function redactLocal(definition: Record<string, unknown>): Record<string, unknown> {
  const trigger = definition['trigger'];
  const nodes = definition['nodes'];
  return {
    ...definition,
    ...(isRecord(trigger) && trigger['secret'] !== undefined
      ? { trigger: { ...trigger, secret: REDACTED } }
      : {}),
    ...(Array.isArray(nodes) ? { nodes: nodes.map(redactNode) } : {}),
  };
}

function redactNode(node: unknown): unknown {
  if (!isRecord(node) || !isRecord(node['params'])) return node;
  const headers = node['params']['headers'];
  if (!isRecord(headers)) return node;
  const safe = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k, CREDENTIAL_HEADER.test(k) ? REDACTED : v]),
  );
  return { ...node, params: { ...node['params'], headers: safe } };
}

/** Nodes keyed by id, so reordering the node list is no change (as REQ-221's diff). */
function keyed(definition: unknown): unknown {
  if (!isRecord(definition) || !Array.isArray(definition['nodes'])) return definition;
  const byId: Record<string, unknown> = {};
  for (const node of definition['nodes']) {
    if (isRecord(node) && typeof node['id'] === 'string') byId[node['id']] = node;
  }
  return { ...definition, nodes: byId };
}

/** `+ path: value`, `- path: value` and `~ path: before -> after`, one per change, by path. */
export function diffLines(from: unknown, to: unknown): string[] {
  const out: string[] = [];
  const walk = (a: unknown, b: unknown, path: readonly string[]): void => {
    if (compact(a) === compact(b)) return;
    const at = path.join('.') || '(root)';
    if (a === undefined) out.push(`+ ${at}: ${compact(b)}`);
    else if (b === undefined) out.push(`- ${at}: ${compact(a)}`);
    else if (isRecord(a) && isRecord(b)) {
      const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
      for (const k of keys) walk(a[k], b[k], [...path, k]);
    } else out.push(`~ ${at}: ${compact(a)} -> ${compact(b)}`);
  };
  walk(keyed(from), keyed(to), []);
  return out;
}
