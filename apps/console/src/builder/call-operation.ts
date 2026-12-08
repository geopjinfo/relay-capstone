import type { Integration } from '@relay/contract';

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
