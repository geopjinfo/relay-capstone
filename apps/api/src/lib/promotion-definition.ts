import { CREDENTIAL_HEADER, type PromotedDefinition } from '@relay/contract';
import { isConnectionRef, isSecretRef, type WorkflowDefinition } from '@relay/engine';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const HEADER_GROUPS = new Set(['headers', 'header']);
/** Query keys that carry a credential when a token travels in the url instead of a header. */
const CREDENTIAL_QUERY =
  /^(api[-_]?key|access[-_]?token|auth[-_]?token|token|key|secret|client[-_]?secret|password|signature|sig)$/i;

type Found = { path: string; message: string };

/**
 * A query value fixed in the definition. A template is filled from run data, like a paging
 * cursor, so it carries nothing of this deployment's.
 */
const isLiteral = (v: unknown): boolean =>
  (typeof v === 'string' && v !== '' && !v.includes('{{')) || typeof v === 'number';

/** Credential-named keys in a url's query, and a password in its userinfo. */
function urlCredentials(url: string, path: string, nodeId: string, out: Found[]): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (parsed.password !== '' || parsed.username !== '')
    out.push({
      path,
      message: `Node ${nodeId} has credentials in its url; use a secret header instead`,
    });
  for (const [key, v] of parsed.searchParams)
    if (CREDENTIAL_QUERY.test(key) && isLiteral(v))
      out.push({
        path,
        message: `Node ${nodeId} sends ${key} in its url query as a value, which a promotion can't carry`,
      });
}

/** Walks params at any depth, so an agent tool's request headers count as much as a node's. */
function walk(value: unknown, path: string, nodeId: string, out: Found[]): void {
  if (Array.isArray(value)) {
    value.forEach((v, i) => {
      walk(v, `${path}.${String(i)}`, nodeId, out);
    });
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, v] of Object.entries(value)) {
    const at = `${path}.${key}`;
    if (HEADER_GROUPS.has(key) && isRecord(v)) {
      for (const [name, header] of Object.entries(v)) {
        if (!CREDENTIAL_HEADER.test(name) || isSecretRef(header) || isConnectionRef(header))
          continue;
        out.push({
          path: `${at}.${name}`,
          message: `Node ${nodeId} sends ${name} as a value; reference a secret or connection so it can be promoted`,
        });
      }
    } else if (key === 'query' && isRecord(v)) {
      for (const [name, q] of Object.entries(v))
        if (CREDENTIAL_QUERY.test(name) && isLiteral(q))
          out.push({
            path: `${at}.${name}`,
            message: `Node ${nodeId} sends ${name} in its query as a value, which a promotion can't carry`,
          });
    } else if (key === 'url' && typeof v === 'string') {
      urlCredentials(v, at, nodeId, out);
    } else {
      walk(v, at, nodeId, out);
    }
  }
}

/**
 * Credentials a promotion would carry as values: credential headers (REQ-045's names) at any
 * depth that aren't secret or connection references, credential-named query keys with a fixed
 * value, and userinfo in a url. A promotion carries names only (D-ENV), so the author moves them into a secret first.
 * Template strings count too, since they can't be told apart from a token. Other literals, such
 * as a password in a request body or code, travel as the version history shows them.
 */
export function literalCredentials(def: WorkflowDefinition): Found[] {
  const found: Found[] = [];
  def.nodes.forEach((node, i) => {
    walk(node.params, `nodes.${String(i)}.params`, node.id, found);
  });
  return found;
}

/**
 * The trigger without its webhook secret, which is a value and stays in its deployment. The
 * signing secret is a secrets-store name, so it travels and the target must have it.
 */
function promotedTrigger(
  t: WorkflowDefinition['trigger'],
): Omit<WorkflowDefinition['trigger'], 'secret'> {
  const copy = { ...t };
  delete copy.secret;
  return copy;
}

/** The definition as a promotion carries it: the webhook secret stays in its deployment. */
export function withoutTriggerSecret(def: WorkflowDefinition): WorkflowDefinition {
  return { ...def, trigger: promotedTrigger(def.trigger) };
}

/** The bundle's definition in the contract's mutable shape; the stored record stays frozen. */
export function promotedWire(def: WorkflowDefinition): PromotedDefinition {
  return {
    ...def,
    trigger: promotedTrigger(def.trigger),
    limits: { ...def.limits },
    nodes: def.nodes.map((n) =>
      n.params === undefined ? { ...n } : { ...n, params: { ...n.params } },
    ),
  };
}
