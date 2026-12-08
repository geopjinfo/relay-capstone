import type { RelayClient, RequestBody, ResponseBody } from '../index.js';
import type { Step } from './nodes.js';

/** The pack-shape definition `POST /workflows`, `/workflows/validate` and the CLI take. */
export type WorkflowDefinition = RequestBody<'/workflows', 'post'>;
type NodeDefinition = WorkflowDefinition['nodes'][number];
export type Trigger = WorkflowDefinition['trigger'];
export type Limits = WorkflowDefinition['limits'];
export type ValidateResult = ResponseBody<'/workflows/validate', 'post', 200>;

type Id<N> = keyof N & string;
type BranchIds<N> = { [K in keyof N]: N[K] extends Step<string, true> ? K : never }[keyof N];

/** A condition's two exits; null ends the run on that branch. */
export interface Branches<I extends string> {
  readonly on_true: I | null;
  readonly on_false: I | null;
}

/**
 * Edges keyed by node id: a condition must name both branches, any other node names its `next`
 * (or null, or nothing, to end the run there). Ids that aren't nodes don't compile.
 */
export type Edges<N> = { readonly [K in BranchIds<N>]: Branches<Id<N>> } & {
  readonly [K in Exclude<keyof N, BranchIds<N>>]?: Id<N> | null;
};

export interface WorkflowSpec<N extends Readonly<Record<string, Step>>> {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly trigger: Trigger;
  readonly entry: Id<N>;
  readonly limits: Limits;
  /** Keyed by node id, in the order the definition lists them. */
  readonly nodes: N;
  readonly edges: Edges<N>;
  readonly usage?: WorkflowDefinition['usage'];
  readonly guards?: WorkflowDefinition['guards'];
  readonly redaction?: WorkflowDefinition['redaction'];
  readonly on_failure?: WorkflowDefinition['on_failure'];
}

/** A definition the builder can't produce: thrown before anything is sent. */
export class DefinitionError extends Error {
  override readonly name = 'DefinitionError';
}

const isObject = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function target(
  nodes: ReadonlySet<string>,
  from: string,
  edge: string,
  to: unknown,
): string | null {
  if (to === null || to === undefined) return null;
  if (typeof to !== 'string' || !nodes.has(to)) {
    const shown = typeof to === 'string' ? `"${to}"` : `a ${typeof to}`;
    throw new DefinitionError(`node "${from}": ${edge} names ${shown}, which is not a node`);
  }
  return to;
}

/** A copy that shares nothing with the caller's object, so a later change can't alter it. */
function copyParams(id: string, params: unknown): Readonly<Record<string, unknown>> {
  if (!isObject(params)) throw new DefinitionError(`node "${id}": params must be an object`);
  try {
    return structuredClone(params);
  } catch {
    throw new DefinitionError(`node "${id}": params must be plain JSON values`);
  }
}

/** The caller's own value for `key`, never one inherited from Object.prototype. */
const own = (o: Readonly<Record<string, unknown>>, key: string): unknown =>
  Object.hasOwn(o, key) ? o[key] : undefined;

function nodeDefinition(
  id: string,
  node: Step,
  edge: unknown,
  ids: ReadonlySet<string>,
): NodeDefinition {
  if (!isObject(node) || typeof node.type !== 'string' || typeof node.branches !== 'boolean') {
    throw new DefinitionError(
      `node "${id}": build nodes with the step factories, such as notify()`,
    );
  }
  if (node.branches !== (node.type === 'condition')) {
    throw new DefinitionError(`node "${id}": build a condition with condition()`);
  }
  const base = { id, type: node.type, params: copyParams(id, node.params) };
  if (node.branches) {
    const onTrue = isObject(edge) ? own(edge, 'on_true') : undefined;
    const onFalse = isObject(edge) ? own(edge, 'on_false') : undefined;
    if (onTrue === undefined || onFalse === undefined) {
      throw new DefinitionError(`node "${id}": a condition needs edges with on_true and on_false`);
    }
    return {
      ...base,
      on_true: target(ids, id, 'on_true', onTrue),
      on_false: target(ids, id, 'on_false', onFalse),
    };
  }
  if (isObject(edge)) {
    throw new DefinitionError(`node "${id}": only a condition has on_true and on_false`);
  }
  return { ...base, next: target(ids, id, 'next', edge) };
}

// A JavaScript object lists keys that look like array indexes first, in number order, so ids
// like "2" can't keep the order they were written in.
const INDEX_LIKE = /^(0|[1-9]\d*)$/;

function checkIds(nodes: object, edges: object): void {
  for (const [what, o] of [
    ['nodes', nodes],
    ['edges', edges],
  ] as const) {
    // A literal `__proto__: x` key sets the prototype instead of adding a node.
    const proto: unknown = isObject(o) ? Object.getPrototypeOf(o) : undefined;
    if (proto !== Object.prototype && proto !== null) {
      throw new DefinitionError(`${what} must be a plain object keyed by node id`);
    }
  }
  for (const id of Object.keys(nodes)) {
    if (id === '' || INDEX_LIKE.test(id)) {
      throw new DefinitionError(
        `node id "${id}" can't keep its order: use an id that isn't empty or a whole number`,
      );
    }
  }
}

/**
 * Builds a pack-shape definition from nodes keyed by id and their edges (REQ-503, REQ-379).
 * Structure is checked here; everything publish validates stays with the server
 * (`checkDefinition`).
 */
export function defineWorkflow<const N extends Readonly<Record<string, Step>>>(
  spec: WorkflowSpec<N>,
): WorkflowDefinition {
  checkIds(spec.nodes, spec.edges);
  const ids = new Set(Object.keys(spec.nodes));
  const edges: Readonly<Record<string, unknown>> = spec.edges;
  for (const key of Object.keys(edges)) {
    if (!ids.has(key)) throw new DefinitionError(`edges name "${key}", which is not a node`);
  }
  if (!ids.has(spec.entry)) {
    throw new DefinitionError(`entry "${spec.entry}" is not a node`);
  }
  const nodes = Object.entries(spec.nodes).map(([id, node]) =>
    nodeDefinition(id, node, own(edges, id), ids),
  );
  const optional = {
    ...(spec.description === undefined ? {} : { description: spec.description }),
    ...(spec.usage === undefined ? {} : { usage: spec.usage }),
    ...(spec.guards === undefined ? {} : { guards: spec.guards }),
    ...(spec.redaction === undefined ? {} : { redaction: spec.redaction }),
    ...(spec.on_failure === undefined ? {} : { on_failure: spec.on_failure }),
  };
  return structuredClone({
    id: spec.id,
    name: spec.name,
    ...optional,
    trigger: spec.trigger,
    entry: spec.entry,
    limits: spec.limits,
    nodes,
  });
}

type RefPath =
  | 'trigger.body'
  | `trigger.body.${string}`
  | `nodes.${string}.output`
  | `nodes.${string}.output.${string}`;

// The engine's template rules (D-008): dot-separated segments, no spaces or braces, and only
// trigger.body and nodes.<id>.output as roots.
const PATH = /^[^\s.{}[\]]+(\.[^\s.{}[\]]+)*$/;

/** `{{path}}` for a param: path lookup only, never an expression. */
export function ref<P extends RefPath>(path: P): `{{${P}}}` {
  const [root, second, third] = path.split('.');
  const rooted =
    (root === 'trigger' && second === 'body') ||
    (root === 'nodes' && second !== undefined && third === 'output');
  if (!PATH.test(path) || !rooted) {
    throw new DefinitionError(
      `"${path}" is not a template path: use trigger.body... or nodes.<id>.output...`,
    );
  }
  return `{{${path}}}`;
}

/** The api answered something other than a validation result. */
export class RelayApiError extends Error {
  override readonly name = 'RelayApiError';
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {
    super(`Relay api answered ${String(status)}`);
  }
}

/** Runs publish validation on the server (`POST /workflows/validate`) and stores nothing. */
export async function checkDefinition(
  client: RelayClient,
  definition: WorkflowDefinition,
): Promise<ValidateResult> {
  const res = await client.POST('/workflows/validate', { body: definition });
  if (res.data === undefined) throw new RelayApiError(res.response.status, res.error);
  return res.data;
}
