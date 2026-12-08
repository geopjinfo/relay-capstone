import { createHash } from 'node:crypto';
import { z } from 'zod';
import { MAX_DELAY_SECONDS } from '@relay/engine';
import type { CatalogNode, CatalogTrigger, CatalogUi } from '@relay/contract';
import { canonicalJson } from './canonical-json.js';

// The catalog file's shape with the prose keys kept: descriptions and `output` are what the
// builder shows. The engine's loader already refused anything it can't run, so this only reads.
const paramFile = z.object({
  type: z.enum(['string', 'number', 'object']),
  required: z.boolean(),
  templatable: z.boolean().optional(),
  enum: z.array(z.string()).optional(),
  description: z.unknown().optional(),
});
type ParamFile = z.infer<typeof paramFile>;

const catalogFile = z.object({
  triggers: z.array(
    z.object({
      type: z.string(),
      description: z.unknown().optional(),
      config: z.record(z.string(), paramFile),
    }),
  ),
  nodes: z.array(
    z.object({
      type: z.string(),
      description: z.unknown().optional(),
      side_effect: z.boolean(),
      requires_approval: z.boolean(),
      params: z.record(z.string(), paramFile),
      branches: z.array(z.enum(['on_true', 'on_false'])).optional(),
      // Prose to the engine, so anything it holds loads; a shape this can't read gives no schema.
      output: z.unknown().optional(),
    }),
  ),
});
type NodeFile = z.infer<typeof catalogFile>['nodes'][number];

type Source = CatalogNode['source'];
type Schema = Record<string, unknown>;
interface Owner {
  readonly kind: 'node' | 'trigger';
  readonly type: string;
}

const JSON_TYPES: ReadonlySet<string> = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'object',
  'array',
  'null',
]);

/**
 * One param as JSON Schema, saying exactly what publish's param check accepts (`checkParams` in
 * the engine): a required string must hold a non-space character, numbers are finite and not
 * negative, `delay.seconds` is capped, and an enum takes only its values.
 */
function paramSchema(owner: Owner, name: string, p: ParamFile): Schema {
  const s: Schema = { type: p.type };
  if (typeof p.description === 'string') s['description'] = p.description;
  if (p.enum !== undefined) s['enum'] = [...p.enum];
  else if (p.type === 'string' && p.required) s['pattern'] = '\\S';
  if (p.type === 'number') {
    s['minimum'] = 0;
    if (owner.kind === 'node' && owner.type === 'delay' && name === 'seconds') {
      s['maximum'] = MAX_DELAY_SECONDS;
    }
    if (
      owner.kind === 'node' &&
      (owner.type === 'wait_event' || owner.type === 'call_workflow') &&
      name === 'timeout_seconds'
    ) {
      s['minimum'] = 1;
      s['maximum'] = MAX_DELAY_SECONDS;
    }
  }
  return s;
}

function objectSchema(
  owner: Owner,
  params: Readonly<Record<string, ParamFile>>,
  closed: boolean,
): Schema {
  const entries = Object.entries(params);
  return {
    type: 'object',
    properties: Object.fromEntries(entries.map(([name, p]) => [name, paramSchema(owner, name, p)])),
    required: entries.filter(([, p]) => p.required).map(([name]) => name),
    // Publish refuses an unknown param, but trigger keys beyond the catalog's come with v2 flags.
    ...(closed ? { additionalProperties: false } : {}),
  };
}

/** `"object|string"` → `{type: ["object", "string"]}`; a word that isn't a JSON type allows anything. */
function fieldSchema(descriptor: string): Schema {
  const types = descriptor.split('|').map((t) => t.trim());
  if (!types.every((t) => JSON_TYPES.has(t))) return {};
  return types.length === 1 ? { type: types[0] } : { type: types };
}

const outputFields = z.record(z.string(), z.string());

function outputOf(n: NodeFile): Pick<CatalogNode, 'output_schema' | 'output_schema_param'> {
  if (typeof n.output === 'string') {
    // Prose like "defined by output_schema": the node's own param is the schema.
    const param = Object.hasOwn(n.params, 'output_schema') ? 'output_schema' : null;
    return { output_schema: null, output_schema_param: param };
  }
  const fields = outputFields.safeParse(n.output);
  if (!fields.success) return { output_schema: null, output_schema_param: null };
  return {
    output_schema: {
      type: 'object',
      properties: Object.fromEntries(
        Object.entries(fields.data).map(([k, d]) => [k, fieldSchema(d)]),
      ),
    },
    output_schema_param: null,
  };
}

function nodesOf(raw: unknown, source: Source, ui: CatalogUi): CatalogNode[] {
  return catalogFile.parse(raw).nodes.map((n) => ({
    type: n.type,
    source,
    description: typeof n.description === 'string' ? n.description : null,
    side_effect: n.side_effect,
    requires_approval: n.requires_approval,
    branches: [...(n.branches ?? [])],
    params_schema: objectSchema({ kind: 'node', type: n.type }, n.params, true),
    templatable: Object.entries(n.params)
      .filter(([, p]) => p.templatable === true)
      .map(([name]) => name),
    ...outputOf(n),
    ui: ui.nodes[n.type] ?? null,
  }));
}

function triggersOf(raw: unknown, source: Source, ui: CatalogUi): CatalogTrigger[] {
  return catalogFile.parse(raw).triggers.map((t) => ({
    type: t.type,
    source,
    description: typeof t.description === 'string' ? t.description : null,
    config_schema: objectSchema({ kind: 'trigger', type: t.type }, t.config, false),
    ui: ui.triggers[t.type] ?? null,
  }));
}

export interface DerivedCatalog {
  readonly version: string;
  readonly triggers: CatalogTrigger[];
  readonly nodes: CatalogNode[];
}

/**
 * The builder's view of the catalogs (REQ-311): pack entries first, then the extension's, each
 * with its schemas and its overlay entry. The version hashes the files and the overlay.
 */
export function deriveCatalog(pack: unknown, extension: unknown, ui: CatalogUi): DerivedCatalog {
  const hasExt = extension !== null && extension !== undefined;
  const version = createHash('sha256')
    .update(canonicalJson({ pack, extension: hasExt ? extension : null, ui }))
    .digest('hex');
  return {
    version: `sha256:${version}`,
    triggers: [
      ...triggersOf(pack, 'pack', ui),
      ...(hasExt ? triggersOf(extension, 'extension', ui) : []),
    ],
    nodes: [...nodesOf(pack, 'pack', ui), ...(hasExt ? nodesOf(extension, 'extension', ui) : [])],
  };
}

/** Output field names per node type, for lint's unknown-field check (REQ-312). */
export function outputFieldsOf(derived: DerivedCatalog): ReadonlyMap<string, readonly string[]> {
  const out = new Map<string, readonly string[]>();
  for (const n of derived.nodes) {
    const props = n.output_schema?.['properties'];
    if (typeof props === 'object' && props !== null && !Array.isArray(props)) {
      out.set(n.type, Object.keys(props));
    }
  }
  return out;
}
