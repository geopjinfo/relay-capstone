import { z } from 'zod';
import { JsonObject } from './common.js';

/** The builder's step categories (REQ-510); the console maps each to its icon and hue. */
export const STEP_CATEGORIES = [
  'trigger',
  'ai',
  'condition',
  'approval',
  'app',
  'code',
  'wait',
  'end',
] as const;
export const StepCategory = z.enum(STEP_CATEGORIES);
export type StepCategory = z.infer<typeof StepCategory>;

/** How the generated form renders a field (REQ-318); a field with none renders by its schema type. */
export const FIELD_WIDGETS = [
  'text',
  'textarea',
  'select',
  'number',
  'duration',
  'currency',
  'json',
  'schema',
  'secret',
  'cron',
] as const;
export const FieldWidget = z.enum(FIELD_WIDGETS);
export type FieldWidget = z.infer<typeof FieldWidget>;

export const CatalogFieldUi = z.strictObject({
  label: z.string().min(1),
  help: z.string().min(1).optional(),
  placeholder: z.string().min(1).optional(),
  widget: FieldWidget.optional(),
  /** Plain words for each enum value, keyed by the value the definition stores. */
  option_labels: z.record(z.string(), z.string().min(1)).optional(),
});
export type CatalogFieldUi = z.infer<typeof CatalogFieldUi>;

/** The plain-language overlay for one node or trigger type (REQ-311, ADR-0004). */
export const CatalogEntryUi = z.strictObject({
  name: z.string().min(1),
  description: z.string().min(1),
  /** A name from the console's icon set (`components/icons.ts`), never a URL. */
  icon: z.string().regex(/^[a-z][a-z0-9-]*$/),
  category: StepCategory,
  /** Keyed by param (or trigger config) name; every key is one the catalog lists. */
  fields: z.record(z.string(), CatalogFieldUi),
});
export type CatalogEntryUi = z.infer<typeof CatalogEntryUi>;

export const CatalogUi = z.strictObject({
  nodes: z.record(z.string(), CatalogEntryUi),
  triggers: z.record(z.string(), CatalogEntryUi),
});
export type CatalogUi = z.infer<typeof CatalogUi>;

const CatalogSource = z.enum(['pack', 'extension']);

export const CatalogNode = z.strictObject({
  type: z.string(),
  source: CatalogSource,
  description: z.string().nullable(),
  side_effect: z.boolean(),
  requires_approval: z.boolean(),
  branches: z.array(z.enum(['on_true', 'on_false'])),
  /** Draft 2020-12, standard keywords only: what publish accepts for `params`, minus template checks. */
  params_schema: JsonObject,
  /** The params whose strings may hold `{{...}}` references, in catalog order. */
  templatable: z.array(z.string()),
  /** Null when the node's own param defines its output (`ai`: see `output_schema_param`). */
  output_schema: JsonObject.nullable(),
  output_schema_param: z.string().nullable(),
  /** Null when the overlay has no entry for the type (an extension without one). */
  ui: CatalogEntryUi.nullable(),
});
export type CatalogNode = z.infer<typeof CatalogNode>;

export const CatalogTrigger = z.strictObject({
  type: z.string(),
  source: CatalogSource,
  description: z.string().nullable(),
  /** The catalog's own config keys; the v2 trigger options (signing, schedule, priority) depend on flags. */
  config_schema: JsonObject,
  ui: CatalogEntryUi.nullable(),
});
export type CatalogTrigger = z.infer<typeof CatalogTrigger>;

/**
 * `GET /catalog` (REQ-222, REQ-311). `pack` is `pack/data/node_catalog.json` as read and
 * `extension` the extension file when RELAY_EXT_CATALOG is on, otherwise null, both unchanged.
 * `nodes` and `triggers` are derived from them for the builder; `version` changes when any of it does.
 */
export const CatalogResponse = z.strictObject({
  pack: JsonObject,
  extension: JsonObject.nullable(),
  version: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  triggers: z.array(CatalogTrigger),
  nodes: z.array(CatalogNode),
});
export type CatalogResponse = z.infer<typeof CatalogResponse>;
