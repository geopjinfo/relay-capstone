import { z } from 'zod';
import { DomainError } from '../errors.js';
import { describeIssues, toParseIssues } from '../parse-issues.js';
import {
  BRANCHES,
  EXTENSION_TYPES,
  isNodeType,
  isPackTriggerType,
  isTriggerType,
  NODE_TYPES,
  PARAM_TYPES,
  PACK_TRIGGER_TYPES,
  type Catalog,
  type ExtensionCatalog,
  type ExtensionTypes,
  type LoadedCatalogs,
  type NodeSpec,
  type NodeType,
  type ParamSpec,
  type TriggerSpec,
} from './catalog.js';
import { EXTENSION_CATALOG_FILE } from './extension-catalog.js';

// The file is pack data with prose keys (_comment, description, notes, output); those are dropped, not rejected.
const paramFileSchema = z
  .object({
    type: z.enum(PARAM_TYPES),
    required: z.boolean(),
    templatable: z.boolean().optional(),
    enum: z.array(z.string()).nonempty().optional(),
  })
  .refine((p) => p.enum === undefined || p.type === 'string', {
    error: 'enum is only allowed on a string param',
    path: ['enum'],
  });

const paramsFileSchema = z.record(z.string(), paramFileSchema);

const catalogFileSchema = z.object({
  triggers: z.array(z.object({ type: z.string(), config: paramsFileSchema })),
  nodes: z.array(
    z.object({
      type: z.string(),
      side_effect: z.boolean(),
      requires_approval: z.boolean(),
      params: paramsFileSchema,
      branches: z.array(z.enum(BRANCHES)).optional(),
    }),
  ),
});

type ParamsFile = z.infer<typeof paramsFileSchema>;
type CatalogFile = z.infer<typeof catalogFileSchema>;

function toParamSpecs(params: ParamsFile): ReadonlyMap<string, ParamSpec> {
  return new Map(
    Object.entries(params).map(([name, p]) => [
      name,
      Object.freeze({
        name,
        type: p.type,
        required: p.required,
        templatable: p.templatable ?? false,
        enum: p.enum === undefined ? null : Object.freeze([...p.enum]),
      }),
    ]),
  );
}

function namesWhere(
  specs: ReadonlyMap<string, ParamSpec>,
  pick: (p: ParamSpec) => boolean,
): readonly string[] {
  return Object.freeze([...specs.values()].filter(pick).map((p) => p.name));
}

/** `node catalog` for the pack file, `extension catalog` for the overlay, so an error names its file. */
type Source = 'node catalog' | 'extension catalog';

function invalid(source: Source, message: string, options?: ErrorOptions): DomainError {
  return new DomainError('catalog_invalid', `${source}: ${message}`, options);
}

function parseFile(source: Source, raw: unknown): CatalogFile {
  const parsed = catalogFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw invalid(source, describeIssues(toParseIssues(parsed.error)), { cause: parsed.error });
  }
  return parsed.data;
}

function checkTypeSet(
  source: Source,
  kind: string,
  listed: readonly string[],
  expected: readonly string[],
  known: (t: string) => boolean,
): void {
  const seen = new Set<string>();
  for (const type of listed) {
    if (!known(type)) throw invalid(source, `unknown ${kind} type ${type}`);
    if (seen.has(type)) throw invalid(source, `duplicate ${kind} type ${type}`);
    seen.add(type);
  }
  const missing = expected.filter((t) => !seen.has(t));
  if (missing.length > 0) throw invalid(source, `missing ${kind} type ${missing.join(', ')}`);
}

function nodeSpec<T extends string>(type: T, n: CatalogFile['nodes'][number]): NodeSpec<T> {
  const params = toParamSpecs(n.params);
  return Object.freeze({
    type,
    sideEffect: n.side_effect,
    requiresApproval: n.requires_approval,
    params,
    requiredParams: namesWhere(params, (p) => p.required),
    templatableParams: namesWhere(params, (p) => p.templatable),
    branches: Object.freeze([...(n.branches ?? [])]),
  });
}

function triggerSpec<T extends string>(
  type: T,
  t: CatalogFile['triggers'][number],
): TriggerSpec<T> {
  const config = toParamSpecs(t.config);
  return Object.freeze({ type, config, requiredConfig: namesWhere(config, (p) => p.required) });
}

function lookup<K extends string, V>(specs: ReadonlyMap<K, V>, kind: string): (type: K) => V {
  return (type) => {
    const spec = specs.get(type);
    if (spec === undefined)
      throw new DomainError('unreachable', `catalog has no ${kind} type ${type}`);
    return spec;
  };
}

/**
 * Turns the parsed node_catalog.json, read once by each app at startup, into typed lookups.
 * Throws `catalog_invalid` on anything the engine can't run, so a bad file stops startup.
 */
export function loadCatalog(raw: unknown): Catalog {
  const source = 'node catalog';
  const file = parseFile(source, raw);
  checkTypeSet(
    source,
    'node',
    file.nodes.map((n) => n.type),
    NODE_TYPES,
    isNodeType,
  );
  checkTypeSet(
    source,
    'trigger',
    file.triggers.map((t) => t.type),
    PACK_TRIGGER_TYPES,
    isPackTriggerType,
  );

  const nodes = new Map<NodeType, NodeSpec>();
  for (const n of file.nodes) {
    if (!isNodeType(n.type)) continue; // checked above; this narrows the type
    nodes.set(n.type, nodeSpec(n.type, n));
  }
  const triggers = new Map<Catalog['triggerTypes'][number], TriggerSpec>();
  for (const t of file.triggers) {
    if (!isPackTriggerType(t.type)) continue;
    triggers.set(t.type, triggerSpec(t.type, t));
  }

  return Object.freeze({
    nodeTypes: Object.freeze([...nodes.keys()]),
    triggerTypes: Object.freeze([...triggers.keys()]),
    node: lookup(nodes, 'node'),
    trigger: lookup(triggers, 'trigger'),
  });
}

/**
 * Loads an extension catalog: the pack's file shape, holding exactly the types in `types` (the
 * ones the engine has executors for), none of which may be a pack type. The pack catalog is
 * loaded separately and never merged with it, so the overlay can't change a pack spec (REQ-207).
 */
export function loadExtensionCatalog(
  raw: unknown,
  types: ExtensionTypes = EXTENSION_TYPES,
): ExtensionCatalog {
  const source = 'extension catalog';
  const file = parseFile(source, raw);
  // Across kinds too, so a later merged view can't confuse an extension node with a pack trigger.
  const packName = (t: string): string | null =>
    isNodeType(t) ? 'node' : isTriggerType(t) ? 'trigger' : null;
  for (const t of [...file.nodes, ...file.triggers].map((e) => e.type)) {
    const kind = packName(t);
    if (kind !== null) throw invalid(source, `${t} is a pack ${kind} type`);
  }
  const nodeSet = new Set(types.nodes);
  const triggerSet = new Set(types.triggers);
  checkTypeSet(
    source,
    'node',
    file.nodes.map((n) => n.type),
    types.nodes,
    (t) => nodeSet.has(t),
  );
  checkTypeSet(
    source,
    'trigger',
    file.triggers.map((t) => t.type),
    types.triggers,
    (t) => triggerSet.has(t),
  );

  const nodes = new Map(file.nodes.map((n) => [n.type, nodeSpec(n.type, n)]));
  const triggers = new Map(file.triggers.map((t) => [t.type, triggerSpec(t.type, t)]));
  return Object.freeze({
    nodeTypes: Object.freeze([...nodes.keys()]),
    triggerTypes: Object.freeze([...triggers.keys()]),
    has: (type: string) => nodes.has(type) || triggers.has(type),
    node: lookup(nodes, 'extension node'),
    trigger: lookup(triggers, 'extension trigger'),
  });
}

/**
 * What api and worker call at startup. The pack catalog always loads; the extension catalog
 * loads only when RELAY_EXT_CATALOG is on, which the flag registry refuses under graded (REQ-207).
 */
export function loadCatalogs(
  packRaw: unknown,
  opts: {
    readonly extension: boolean;
    /** Tests pass their own; the apps use the shipped one. Never read when `extension` is off. */
    readonly extensionFile?: unknown;
    readonly extensionTypes?: ExtensionTypes;
    /** Extension node types left out, as if unknown: call_operation without its flag (REQ-494). */
    readonly omitNodeTypes?: readonly string[];
  },
): LoadedCatalogs {
  const pack = loadCatalog(packRaw);
  const omit = opts.omitNodeTypes ?? [];
  const types = opts.extensionTypes ?? EXTENSION_TYPES;
  const extension = opts.extension
    ? loadExtensionCatalog(
        extensionFileWithout(opts.extensionFile ?? EXTENSION_CATALOG_FILE, omit),
        { ...types, nodes: types.nodes.filter((t) => !omit.includes(t)) },
      )
    : null;
  return Object.freeze({ pack, extension });
}

/** The extension file without these node types; anything that isn't the file's shape is returned as is. */
export function extensionFileWithout(raw: unknown, omit: readonly string[]): unknown {
  if (omit.length === 0 || typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return raw;
  }
  const nodes: unknown = Reflect.get(raw, 'nodes');
  if (!Array.isArray(nodes)) return raw;
  return {
    ...raw,
    nodes: nodes.filter((n: unknown) => {
      const type: unknown =
        typeof n === 'object' && n !== null ? Reflect.get(n, 'type') : undefined;
      return typeof type !== 'string' || !omit.includes(type);
    }),
  };
}
