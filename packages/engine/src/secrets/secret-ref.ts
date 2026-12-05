import type { NodeDef, WorkflowDefinition } from '../definition/definition.js';

/**
 * A secret's name (REQ-223): a letter, then letters, digits and `_`, at most 64 characters, the
 * shape an environment variable has. The `secrets_name_check` constraint in migration 0016 is
 * the same pattern, and the contract's copy is checked equal to this one.
 */
export const SECRET_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** The key a definition uses to point at a secret: `{"$secret": "STRIPE_KEY"}`. */
export const SECRET_REF_KEY = '$secret';

/** A reference as a definition writes it; the value never appears in a definition. */
export interface SecretRefValue {
  readonly [SECRET_REF_KEY]: string;
}

/** Where a reference sits in a node's params, as keys from the params object down. */
export interface SecretRefSite {
  readonly path: readonly string[];
  readonly name: string;
}

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Any object with a `$secret` key, well formed or not; publish refuses the malformed ones. */
export function hasSecretKey(value: unknown): value is Readonly<Record<string, unknown>> {
  return isPlainObject(value) && Object.hasOwn(value, SECRET_REF_KEY);
}

/** Exactly one own key, `$secret`, naming a secret by a valid name. */
export function isSecretRef(value: unknown): value is SecretRefValue {
  if (!hasSecretKey(value)) return false;
  const name = value[SECRET_REF_KEY];
  return (
    Object.keys(value).length === 1 && typeof name === 'string' && SECRET_NAME_PATTERN.test(name)
  );
}

/**
 * The params a reference may sit in (REQ-223, D-311): an `http_request` header value, or
 * anywhere in its body. Never a URL, where a value would reach error messages, logs and the
 * trace, and never a node whose input is shown to a model or a person.
 */
export const SECRET_REF_PARAMS: Readonly<Partial<Record<string, readonly string[]>>> = {
  http_request: ['headers', 'body'],
  // REQ-626, REQ-627: the provider key or SMTP password, sent only to the worker's transport.
  send_email: ['credential'],
};

/**
 * Node types whose destination is the worker's config, not a param, so a secret they send can't
 * be pointed elsewhere and needs no literal `url` (REQ-626).
 */
export const FIXED_DESTINATION_TYPES: ReadonlySet<string> = new Set(['send_email']);

/** Every object with a `$secret` key under `value`, with its path; arrays index by position. */
export function secretKeySites(
  value: unknown,
  path: readonly string[] = [],
): { readonly path: readonly string[]; readonly value: Readonly<Record<string, unknown>> }[] {
  if (hasSecretKey(value)) return [{ path, value }];
  if (Array.isArray(value)) return value.flatMap((v, i) => secretKeySites(v, [...path, String(i)]));
  if (isPlainObject(value))
    return Object.entries(value).flatMap(([k, v]) => secretKeySites(v, [...path, k]));
  return [];
}

/** Whether a reference at `path` (from the params object) is somewhere it may resolve. */
export function refAllowedAt(nodeType: string, path: readonly string[]): boolean {
  const [param, ...rest] = path;
  if (param === undefined || !(SECRET_REF_PARAMS[nodeType] ?? []).includes(param)) return false;
  // A header is a flat name to value map, so a reference is the value itself.
  return param === 'headers' ? rest.length === 1 : true;
}

/**
 * The references in a node's own params, where they may resolve. Read from the definition, never
 * from the resolved input: a template can render a `{"$secret": ...}` object out of a trigger
 * body, and that must stay data, or a caller could pick which secret a step sends.
 */
export function nodeSecretRefs(node: NodeDef): readonly SecretRefSite[] {
  return secretKeySites(node.params ?? {}).flatMap(({ path, value }) =>
    isSecretRef(value) && refAllowedAt(node.type, path)
      ? [{ path, name: value[SECRET_REF_KEY] }]
      : [],
  );
}

/** Every secret name a definition references, sorted and once each; what a trigger pins. */
export function definitionSecretNames(def: WorkflowDefinition): readonly string[] {
  const names = new Set(def.nodes.flatMap((n) => nodeSecretRefs(n).map((r) => r.name)));
  return [...names].sort();
}

// Scheme and authority with no template in them, ending where the path, query or fragment starts.
const LITERAL_ORIGIN = /^(https?:\/\/[^/?#{}@\s]+)(?=[/?#]|$)/i;

/**
 * The origin of a URL param as published, when no template can change it: the scheme and host
 * are literal and something other than a template follows the host. Null otherwise. A step that
 * sends a secret must keep this origin (REQ-223, D-311), or a caller who controls a templated
 * host, or a value pasted straight after it (`{{x}}` = `@evil.test`), would choose where it goes.
 */
export function literalOrigin(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  const m = LITERAL_ORIGIN.exec(url);
  if (m?.[1] === undefined) return null;
  return URL.parse(m[1])?.origin ?? null;
}

function setAt(target: unknown, path: readonly string[], replacement: unknown): unknown {
  const [head, ...rest] = path;
  if (head === undefined) return replacement;
  if (Array.isArray(target)) {
    const i = Number(head);
    if (!Number.isInteger(i) || i < 0 || i >= target.length) return target;
    const items: readonly unknown[] = target;
    const copy = [...items];
    copy[i] = setAt(copy[i], rest, replacement);
    return copy;
  }
  if (isPlainObject(target) && Object.hasOwn(target, head)) {
    // fromEntries keeps a `__proto__` key as data, as resolveDeep does.
    return Object.fromEntries(
      Object.entries(target).map(([k, v]) => [k, k === head ? setAt(v, rest, replacement) : v]),
    );
  }
  return target;
}

/**
 * The input with each site's reference replaced by its value. Only a site that still holds the
 * same reference changes, so the caller's input is never mutated and a site a template replaced
 * is left alone.
 */
export function materializeSecrets(
  input: Readonly<Record<string, unknown>>,
  sites: readonly SecretRefSite[],
  values: ReadonlyMap<string, string>,
): Record<string, unknown> {
  let out: unknown = input;
  for (const site of sites) {
    const value = values.get(site.name);
    if (value === undefined || !isSecretRef(valueAt(out, site.path))) continue;
    out = setAt(out, site.path, value);
  }
  return isPlainObject(out) ? { ...out } : {};
}

function valueAt(value: unknown, path: readonly string[]): unknown {
  let cur: unknown = value;
  for (const key of path) {
    if (Array.isArray(cur)) cur = cur.at(Number(key));
    else if (isPlainObject(cur) && Object.hasOwn(cur, key)) cur = cur[key];
    else return undefined;
  }
  return cur;
}
