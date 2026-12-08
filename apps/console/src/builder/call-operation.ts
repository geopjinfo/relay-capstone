import type { Integration, IntegrationAuthScheme, IntegrationOperation } from '@relay/contract';

/** One operation as an integration's detail lists it. */
export type OperationSummary = Integration['operations'][number];

/** The literal params that pin a call_operation step to one operation (REQ-494, D-1514). */
export interface OperationPin {
  readonly integration: string;
  readonly version: number;
  readonly operation: string;
  readonly method: string;
}

/** The step's params groups, in the order the form shows them. */
export const PARAM_GROUPS = ['path', 'query', 'header', 'body'] as const;
export type ParamGroup = (typeof PARAM_GROUPS)[number];

/** One input the form draws for an operation parameter. */
export interface OperationField {
  readonly group: Exclude<ParamGroup, 'body'>;
  readonly name: string;
  readonly required: boolean;
  readonly type: 'string' | 'number' | 'integer' | 'boolean' | 'json';
  readonly options: readonly string[];
  readonly description?: string;
}

export interface OperationForm {
  readonly fields: readonly OperationField[];
  /** null when the operation takes no body. */
  readonly body: { readonly required: boolean } | null;
}

type Json = Readonly<Record<string, unknown>>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const MAX_RESULTS = 50;

/**
 * Pickable operations matching every word of the query, by name, id, path, method, tag or description.
 * Name and id hits sort first, then spec order, so the list doesn't jump while typing.
 */
export function searchOperations(
  operations: readonly OperationSummary[],
  query: string,
  limit = MAX_RESULTS,
): OperationSummary[] {
  // The step has no TRACE method, so publish would refuse one.
  const pickable = operations.filter((op) => op.method !== 'trace');
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return pickable.slice(0, limit);
  const scored: { op: OperationSummary; rank: number; at: number }[] = [];
  pickable.forEach((op, at) => {
    const strong = `${op.name} ${op.id}`.toLowerCase();
    const weak = [op.method, op.path, ...op.tags, op.description ?? ''].join(' ').toLowerCase();
    let rank = 0;
    for (const w of words) {
      if (strong.includes(w)) rank += 2;
      else if (weak.includes(w)) rank += 1;
      else return;
    }
    scored.push({ op, rank, at });
  });
  scored.sort((a, b) => b.rank - a.rank || a.at - b.at);
  return scored.slice(0, limit).map((s) => s.op);
}

/** The pin params for an operation; the step's method enum is upper case. */
export function pinOf(integration: string, version: number, op: OperationSummary): OperationPin {
  return { integration, version, operation: op.id, method: op.method.toUpperCase() };
}

/** The pin a step's params hold, or null when any part is missing or the wrong type. */
export function pinIn(params: unknown): OperationPin | null {
  if (!isObject(params)) return null;
  const { integration, version, operation, method } = params;
  if (typeof integration !== 'string' || integration === '') return null;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return null;
  if (typeof operation !== 'string' || operation === '') return null;
  if (typeof method !== 'string' || method === '') return null;
  return { integration, version, operation, method };
}

/**
 * Params for a newly picked operation. Values typed for a group the new operation still has are
 * kept, so re-picking after a re-import doesn't wipe the form; everything else is dropped, since
 * the publish check would refuse a property the operation doesn't take.
 */
export function pickOperation(
  previous: unknown,
  pin: OperationPin,
  form: OperationForm,
): Record<string, unknown> {
  const prev = isObject(previous) ? previous : {};
  const next: Record<string, unknown> = { ...pin };
  for (const group of ['path', 'query', 'header'] as const) {
    const names = new Set(form.fields.filter((f) => f.group === group).map((f) => f.name));
    const old = prev[group];
    if (!isObject(old)) continue;
    const kept = Object.fromEntries(Object.entries(old).filter(([k]) => names.has(k)));
    if (Object.keys(kept).length > 0) next[group] = kept;
  }
  if (form.body !== null && prev['body'] !== undefined) next['body'] = prev['body'];
  // A connection was chosen for this integration's server; another one's origin would refuse it.
  if (prev['auth'] !== undefined && prev['integration'] === pin.integration)
    next['auth'] = prev['auth'];
  return next;
}

/**
 * The server the worker will call: the first absolute http(s) URL with no template, query or
 * fragment. Mirrors the executor's serverOf, so the badge's vendor preset matches the real target.
 */
export function firstServer(servers: readonly string[]): string | null {
  for (const raw of servers) {
    if (raw.includes('{')) continue;
    const url = URL.parse(raw);
    if (url === null || (url.protocol !== 'https:' && url.protocol !== 'http:')) continue;
    if (url.search !== '' || url.hash !== '') continue;
    return raw;
  }
  return null;
}

function fieldType(schema: Json): OperationField['type'] {
  const t = schema['type'];
  return t === 'string' || t === 'number' || t === 'integer' || t === 'boolean' ? t : 'json';
}

/**
 * The form for an operation's params_schema (REQ-494): one field per path, query and header
 * property, and a JSON body when it takes one. Only the importer's own wrapper shape is read;
 * the publish check and the worker stay the validators.
 */
export function operationForm(paramsSchema: unknown): OperationForm {
  const props = isObject(paramsSchema) ? paramsSchema['properties'] : undefined;
  if (!isObject(props)) return { fields: [], body: null };
  const topRequired = isObject(paramsSchema) ? paramsSchema['required'] : undefined;
  const top = new Set(Array.isArray(topRequired) ? topRequired : []);
  const fields: OperationField[] = [];
  for (const group of ['path', 'query', 'header'] as const) {
    const g = props[group];
    if (!isObject(g) || !isObject(g['properties'])) continue;
    const req = Array.isArray(g['required']) ? g['required'] : [];
    for (const [name, raw] of Object.entries(g['properties'])) {
      const schema = isObject(raw) ? raw : {};
      const values = Array.isArray(schema['enum'])
        ? schema['enum'].filter((v): v is string => typeof v === 'string')
        : [];
      const description = schema['description'];
      fields.push({
        group,
        name,
        required: req.includes(name),
        type: fieldType(schema),
        options: values,
        ...(typeof description === 'string' ? { description } : {}),
      });
    }
  }
  const body = Object.hasOwn(props, 'body') ? { required: top.has('body') } : null;
  return { fields, body };
}

/** One credential the step needs: the header it fills and the connection types that carry it. */
export interface AuthNeed {
  readonly scheme: string;
  readonly header: string;
  readonly connectionTypes: readonly string[];
}

/**
 * How an operation can be signed: `none` needs no auth, `choices` lists each alternative the spec
 * allows (all needs in one alternative go together, and `optional` when it may go unsigned), `unsupported` means no connection can carry
 * it, and `unknown` is a version imported before auth was kept (D-1512).
 */
export type AuthOptions =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'choices';
      readonly alternatives: readonly (readonly AuthNeed[])[];
      /** The spec also lets the call go unsigned. */
      readonly optional: boolean;
    }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'unknown' };

function headerOf(scheme: IntegrationAuthScheme): string | null {
  switch (scheme.kind) {
    case 'bearer':
    case 'basic':
    case 'oauth2':
      return 'Authorization';
    case 'api_key':
      return scheme.header;
    case 'unsupported':
      return null;
  }
}

/** The parts of an operation that say how it is signed. */
export type AuthOperation = Pick<IntegrationOperation, 'security' | 'auth_schemes'>;

/** How an operation can be signed, from its `security` alternatives and `auth_schemes`. */
export function authOptions(op: AuthOperation): AuthOptions {
  if (op.security === undefined || op.auth_schemes === null) return { kind: 'unknown' };
  if (op.security === null) return { kind: 'unsupported' };
  if (op.security.length === 0) return { kind: 'none' };
  const byName = new Map(op.auth_schemes.map((s) => [s.name, s.scheme]));
  const alternatives: AuthNeed[][] = [];
  let optional = false;
  for (const alt of op.security) {
    // An empty alternative means the call may go unsigned.
    if (alt.length === 0) {
      optional = true;
      continue;
    }
    const needs: AuthNeed[] = [];
    for (const name of alt) {
      const scheme = byName.get(name);
      const header = scheme === undefined ? null : headerOf(scheme);
      if (scheme === undefined || header === null) break;
      needs.push({ scheme: name, header, connectionTypes: scheme.connection_types });
    }
    if (needs.length === alt.length) alternatives.push(needs);
  }
  if (alternatives.length === 0) return optional ? { kind: 'none' } : { kind: 'unsupported' };
  return { kind: 'choices', alternatives, optional };
}

/** The connection named in a step's `auth` for a header, matched the way HTTP matches names. */
export function connectionFor(auth: unknown, header: string): string | null {
  if (!isObject(auth)) return null;
  const lower = header.toLowerCase();
  for (const [k, v] of Object.entries(auth)) {
    if (k.toLowerCase() !== lower || !isObject(v)) continue;
    const name = v['$connection'];
    return typeof name === 'string' ? name : null;
  }
  return null;
}

/**
 * `auth` with one header set to a connection ref, or cleared with null. Another spelling of the
 * same header is dropped, since publish refuses two spellings of one credential header.
 */
export function withConnection(
  auth: unknown,
  header: string,
  connection: string | null,
): Record<string, unknown> | undefined {
  const lower = header.toLowerCase();
  const rest = Object.entries(isObject(auth) ? auth : {}).filter(
    ([k]) => k.toLowerCase() !== lower,
  );
  const next = Object.fromEntries(
    connection === null ? rest : [...rest, [header, { $connection: connection }]],
  );
  return Object.keys(next).length === 0 ? undefined : next;
}

/** One value of a params group, such as `path.customer`. */
export function groupValue(params: unknown, group: ParamGroup, name: string): unknown {
  const g = isObject(params) ? params[group] : undefined;
  if (!isObject(g)) return undefined;
  // Header names match whatever their spelling, as HTTP matches them.
  if (group === 'header') {
    const lower = name.toLowerCase();
    return Object.entries(g).find(([k]) => k.toLowerCase() === lower)?.[1];
  }
  return Object.hasOwn(g, name) ? g[name] : undefined;
}

/**
 * The group with one value set, or removed when undefined; undefined once the group is empty.
 * With `fold`, another spelling of the name is replaced too, as for header names.
 */
export function withGroupValue(
  group: unknown,
  name: string,
  value: unknown,
  fold = false,
): Record<string, unknown> | undefined {
  const lower = name.toLowerCase();
  const rest = Object.entries(isObject(group) ? group : {}).filter(([k]) =>
    fold ? k.toLowerCase() !== lower : k !== name,
  );
  const next = Object.fromEntries(value === undefined ? rest : [...rest, [name, value]]);
  return Object.keys(next).length === 0 ? undefined : next;
}

const NUMBER = /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/;

/**
 * Text typed into a parameter, stored as the type its check expects: the check is typed, so "5"
 * would fail an integer. Anything that doesn't read as that type, a template included, stays text.
 */
export function scalarFrom(field: Pick<OperationField, 'type'>, text: unknown): unknown {
  if (typeof text !== 'string') return text;
  const t = text.trim();
  if ((field.type === 'number' || field.type === 'integer') && NUMBER.test(t)) {
    const n = Number(t);
    if (Number.isFinite(n) && (field.type === 'number' || Number.isInteger(n))) return n;
  }
  if (field.type === 'boolean' && (t === 'true' || t === 'false')) return t === 'true';
  return text;
}

/** `auth` without the given headers, whatever their spelling. */
export function withoutHeaders(
  auth: unknown,
  headers: readonly string[],
): Record<string, unknown> | undefined {
  const drop = new Set(headers.map((h) => h.toLowerCase()));
  const rest = Object.entries(isObject(auth) ? auth : {}).filter(
    ([k]) => !drop.has(k.toLowerCase()),
  );
  return rest.length === 0 ? undefined : Object.fromEntries(rest);
}
