import type { NodeDef, WorkflowDefinition } from '../definition/definition.js';
import type { SecretRef } from '../ports/secret-cipher.js';
import { agentMcpConnections } from '../executors/agent-params.js';
import { isFirstPartyNodeType } from '../executors/first-party.js';
import { SECRET_NAME_PATTERN } from './secret-ref.js';

/** The key a definition uses to point at a connection: `{"$connection": "CRM"}` (REQ-460). */
export const CONNECTION_REF_KEY = '$connection';

export interface ConnectionRefValue {
  readonly [CONNECTION_REF_KEY]: string;
}

/**
 * A reference in a header value: the param group that holds it (`headers` on `http_request`,
 * `auth` on `call_operation`), the header it fills and the connection it names.
 */
export interface ConnectionRefSite {
  readonly group: ConnectionRefGroup;
  readonly header: string;
  readonly name: string;
}

export type ConnectionRefGroup = 'headers' | 'auth';

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function hasConnectionKey(value: unknown): value is Readonly<Record<string, unknown>> {
  return isPlainObject(value) && Object.hasOwn(value, CONNECTION_REF_KEY);
}

/** Exactly one own key, `$connection`, naming a connection by a valid name. */
export function isConnectionRef(value: unknown): value is ConnectionRefValue {
  if (!hasConnectionKey(value)) return false;
  const name = value[CONNECTION_REF_KEY];
  return (
    Object.keys(value).length === 1 && typeof name === 'string' && SECRET_NAME_PATTERN.test(name)
  );
}

/** Every object with a `$connection` key under `value`, with its path; arrays index by position. */
export function connectionKeySites(
  value: unknown,
  path: readonly string[] = [],
): { readonly path: readonly string[]; readonly value: Readonly<Record<string, unknown>> }[] {
  if (hasConnectionKey(value)) return [{ path, value }];
  if (Array.isArray(value))
    return value.flatMap((v, i) => connectionKeySites(v, [...path, String(i)]));
  if (isPlainObject(value))
    return Object.entries(value).flatMap(([k, v]) => connectionKeySites(v, [...path, k]));
  return [];
}

/**
 * A connection is a credential for a request, so it may only be a header value (D-1272): an
 * `http_request` header, or a `call_operation`, `slack_message` or `sheets_append_row` auth header (D-1516, D-1535, D-1536). The worker renders it for
 * that header, checks the request's origin against the connection's allowed origins, and never
 * puts it anywhere a body, URL or log would show it.
 */
export function connectionRefGroup(nodeType: string): ConnectionRefGroup | null {
  if (nodeType === 'http_request') return 'headers';
  if (nodeType === 'call_operation' || isFirstPartyNodeType(nodeType)) return 'auth';
  return null;
}

export function connectionRefAllowedAt(nodeType: string, path: readonly string[]): boolean {
  const group = connectionRefGroup(nodeType);
  return group !== null && path.length === 2 && path[0] === group;
}

/**
 * The references in a node's own params, where they may resolve. Read from the definition, never
 * from the resolved input, so a template that renders a `{"$connection": ...}` object out of
 * trigger data stays data.
 */
export function nodeConnectionRefs(node: NodeDef): readonly ConnectionRefSite[] {
  const group = connectionRefGroup(node.type);
  if (group === null) return [];
  return connectionKeySites(node.params ?? {}).flatMap(({ path, value }) => {
    const header = path[1];
    return isConnectionRef(value) && connectionRefAllowedAt(node.type, path) && header !== undefined
      ? [{ group, header, name: value[CONNECTION_REF_KEY] }]
      : [];
  });
}

/**
 * Every connection a definition references, sorted and once each; what a trigger pins. An agent's
 * MCP tools name their connection too (REQ-470), so a run calls the server version it pinned.
 */
export function definitionConnectionNames(def: WorkflowDefinition): readonly string[] {
  return [
    ...new Set(
      def.nodes.flatMap((n) => [
        ...nodeConnectionRefs(n).map((r) => r.name),
        ...(n.type === 'agent' ? agentMcpConnections(n.params ?? {}) : []),
      ]),
    ),
  ].sort();
}

/**
 * The input with each site's header set to its rendered value. Only a header that still holds
 * the same reference changes, so the caller's input is never mutated and a header a template
 * replaced is left alone.
 */
export function materializeConnections(
  input: Readonly<Record<string, unknown>>,
  sites: readonly ConnectionRefSite[],
  values: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...input };
  for (const group of new Set(sites.map((s) => s.group))) {
    const headers = input[group];
    if (!isPlainObject(headers)) continue;
    const next: Record<string, unknown> = Object.fromEntries(Object.entries(headers));
    for (const { header, name } of sites.filter((s) => s.group === group)) {
      const value = values.get(header);
      const at = next[header];
      if (value !== undefined && isConnectionRef(at) && at[CONNECTION_REF_KEY] === name)
        next[header] = value;
    }
    out[group] = next;
  }
  return out;
}

/**
 * The sealing context of a connection version's credentials (D-1270). The `connection:` prefix
 * can't appear in a secret name, so a connection's ciphertext never opens as a secret, nor a
 * secret as this.
 */
export const connectionSecretRef = (
  workspaceId: string,
  name: string,
  version: number,
): SecretRef => ({ workspaceId, name: `connection:${name}`, version });

/**
 * The sealing context of a consent's tokens (REQ-466 part two). A grant belongs to the connection,
 * not a version, so the version is fixed at 0; the access and refresh tokens each have their own
 * prefix, so neither opens as the other, a credential or a secret.
 */
export const connectionGrantRef = (
  workspaceId: string,
  name: string,
  which: 'access' | 'refresh',
): SecretRef => ({ workspaceId, name: `connection-grant-${which}:${name}`, version: 0 });

/**
 * The sealing context of a version's cached OAuth2 access token (REQ-466). Its own prefix, so a
 * token never opens as the version's credentials or a secret, nor those as a token.
 */
export const connectionTokenRef = (
  workspaceId: string,
  name: string,
  version: number,
): SecretRef => ({ workspaceId, name: `connection-token:${name}`, version });
