import type { WorkflowDefinition } from '@relay/contract';
import {
  CLIP_MAX_BYTES,
  CLIP_MAX_DEPTH,
  CREDENTIAL_HEADER,
  depthWithin,
  REDACTED,
} from './clipboard.js';

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

// The contract's own field order, so the text reads like the API reference.
const TOP = [
  'id',
  'name',
  'description',
  'usage',
  'guards',
  'trigger',
  'on_failure',
  'redaction',
  'ai_routes',
  'ai_cache',
  'entry',
  'limits',
  'nodes',
] as const;
const NODE = ['id', 'type', 'params', 'next', 'on_true', 'on_false'] as const;

function ordered(value: Json, first: readonly string[]): Json {
  const keys = [
    ...first.filter((k) => Object.hasOwn(value, k)),
    ...Object.keys(value)
      .filter((k) => !first.includes(k))
      .sort(),
  ];
  return Object.fromEntries(keys.map((k) => [k, value[k]]));
}

// A credential header shows as the placeholder, as the builder's Copy writes it (REQ-316).
function hideCredentials(params: unknown): unknown {
  if (!isObject(params) || !isObject(params['headers'])) return params;
  const headers = Object.fromEntries(
    Object.entries(params['headers']).map(([name, v]) => [
      name,
      CREDENTIAL_HEADER.test(name) && typeof v === 'string' && v !== '' ? REDACTED : v,
    ]),
  );
  return { ...params, headers };
}

// Params and their nested objects sort by key, so two drafts that mean the same read the same.
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((k) => [k, sorted(value[k])]),
  );
}

/**
 * The definition as the developer view shows it (REQ-324): the contract's key order at the top
 * and in each node, params sorted, two-space indent, and the trigger's secret as `[Redacted]`.
 */
export function canonicalJson(definition: WorkflowDefinition): string {
  const top = ordered({ ...definition }, TOP);
  if (isObject(top['trigger'])) {
    const trigger = ordered({ ...top['trigger'] }, ['type']);
    if (trigger['secret'] !== undefined) trigger['secret'] = REDACTED;
    top['trigger'] = trigger;
  }
  if (Array.isArray(top['nodes'])) {
    top['nodes'] = top['nodes'].map((node: unknown) => {
      if (!isObject(node)) return node;
      const out = ordered(node, NODE);
      if (isObject(out['params'])) out['params'] = hideCredentials(sorted(out['params']));
      return out;
    });
  }
  return JSON.stringify(top, null, 2);
}

export type Parsed =
  | { readonly ok: true; readonly definition: WorkflowDefinition }
  | { readonly ok: false; readonly message: string };

const NODE_KEYS: ReadonlySet<string> = new Set(NODE);
const TOP_KEYS: ReadonlySet<string> = new Set(TOP);

function shapeProblem(value: Json): string | null {
  for (const key of Object.keys(value)) {
    if (!TOP_KEYS.has(key)) return `The definition has an unknown key "${key}".`;
  }
  for (const key of ['id', 'name', 'entry'] as const) {
    if (typeof value[key] !== 'string' || value[key] === '')
      return `"${key}" must be a text value.`;
  }
  if (!isObject(value['trigger']) || typeof value['trigger']['type'] !== 'string')
    return '"trigger" must be an object with a "type".';
  if (!isObject(value['limits'])) return '"limits" must be an object.';
  const nodes = value['nodes'];
  if (!Array.isArray(nodes)) return '"nodes" must be a list.';
  const seen = new Set<string>();
  for (const [i, node] of nodes.entries()) {
    const at = `Step ${String(i + 1)}`;
    if (!isObject(node)) return `${at} must be an object.`;
    if (typeof node['id'] !== 'string' || node['id'] === '') return `${at} needs an "id".`;
    if (seen.has(node['id'])) return `Two steps share the id "${node['id']}".`;
    seen.add(node['id']);
    if (typeof node['type'] !== 'string') return `Step "${node['id']}" needs a "type".`;
    if (node['params'] !== undefined && !isObject(node['params']))
      return `Step "${node['id']}" has "params" that aren't an object.`;
    for (const key of Object.keys(node)) {
      if (!NODE_KEYS.has(key)) return `Step "${node['id']}" has an unknown key "${key}".`;
    }
    for (const edge of ['next', 'on_true', 'on_false'] as const) {
      const to = node[edge];
      if (to !== undefined && to !== null && typeof to !== 'string')
        return `Step "${node['id']}" has a "${edge}" that isn't a step id or null.`;
    }
  }
  return null;
}

// A placeholder header keeps the draft's own value for the same step and header, or empties.
function restoreCredentials(value: WorkflowDefinition, current: WorkflowDefinition): void {
  for (const node of value.nodes) {
    const headers = node.params?.['headers'];
    if (!isObject(headers)) continue;
    const before = current.nodes.find((n) => n.id === node.id)?.params?.['headers'];
    for (const [name, v] of Object.entries(headers)) {
      if (v !== REDACTED || !CREDENTIAL_HEADER.test(name)) continue;
      const kept = isObject(before) && Object.hasOwn(before, name) ? before[name] : '';
      headers[name] = kept;
    }
  }
}

// Only what the canvas needs to draw; the api's validate route answers for the rest.
function drawable(value: Json): value is Json & WorkflowDefinition {
  return shapeProblem(value) === null;
}

/**
 * Reads the developer view's text back (REQ-324). Only what the canvas needs to draw is checked
 * here; the builder's own check against the api (REQ-312) judges the rest, as for any edit. A
 * `[Redacted]` secret keeps the draft's secret, so showing the text can never change it.
 */
export function parseDefinitionJson(text: string, current: WorkflowDefinition): Parsed {
  if (text.length > CLIP_MAX_BYTES || new TextEncoder().encode(text).length > CLIP_MAX_BYTES) {
    return { ok: false, message: `The JSON is over ${String(CLIP_MAX_BYTES / 1024)} KB.` };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : 'This isn’t valid JSON.' };
  }
  if (!isObject(value)) return { ok: false, message: 'The definition must be a JSON object.' };
  if (!depthWithin(value, CLIP_MAX_DEPTH)) {
    return {
      ok: false,
      message: `The JSON nests more than ${String(CLIP_MAX_DEPTH)} levels deep.`,
    };
  }
  if (!drawable(value)) return { ok: false, message: shapeProblem(value) ?? 'Unreadable.' };
  // The id is the address the draft saves to; another workflow's would only fail at Publish.
  if (value.id !== current.id) {
    return {
      ok: false,
      message: `The id must stay "${current.id}". Copy steps, not whole workflows.`,
    };
  }
  restoreCredentials(value, current);
  if (value.trigger.secret === REDACTED) {
    const kept = current.trigger.secret;
    if (kept === undefined) delete value.trigger.secret;
    else value.trigger.secret = kept;
  }
  return { ok: true, definition: value };
}
