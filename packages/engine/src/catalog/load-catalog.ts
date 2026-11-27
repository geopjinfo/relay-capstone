import { z } from 'zod';
import { DomainError } from '../errors.js';
import { describeIssues, toParseIssues } from '../parse-issues.js';
import {
  BRANCHES,
  isNodeType,
  isTriggerType,
  NODE_TYPES,
  PARAM_TYPES,
  TRIGGER_TYPES,
  type Catalog,
  type NodeSpec,
  type NodeType,
  type ParamSpec,
  type TriggerSpec,
  type TriggerType,
} from './catalog.js';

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

function invalid(message: string, options?: ErrorOptions): DomainError {
  return new DomainError('catalog_invalid', `node catalog: ${message}`, options);
}

function checkTypeSet(
  kind: string,
  listed: readonly string[],
  expected: readonly string[],
  known: (t: string) => boolean,
): void {
  const seen = new Set<string>();
  for (const type of listed) {
    if (!known(type)) throw invalid(`unknown ${kind} type ${type}`);
    if (seen.has(type)) throw invalid(`duplicate ${kind} type ${type}`);
    seen.add(type);
  }
  const missing = expected.filter((t) => !seen.has(t));
  if (missing.length > 0) throw invalid(`missing ${kind} type ${missing.join(', ')}`);
}

/**
 * Turns the parsed node_catalog.json, read once by each app at startup, into typed lookups.
 * Throws `catalog_invalid` on anything the engine can't run, so a bad file stops startup.
 */
export function loadCatalog(raw: unknown): Catalog {
  const parsed = catalogFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw invalid(describeIssues(toParseIssues(parsed.error)), { cause: parsed.error });
  }
  const file = parsed.data;
  checkTypeSet(
    'node',
    file.nodes.map((n) => n.type),
    NODE_TYPES,
    isNodeType,
  );
  checkTypeSet(
    'trigger',
    file.triggers.map((t) => t.type),
    TRIGGER_TYPES,
    isTriggerType,
  );

  const nodes = new Map<NodeType, NodeSpec>();
  for (const n of file.nodes) {
    if (!isNodeType(n.type)) continue; // checked above; this narrows the type
    const params = toParamSpecs(n.params);
    nodes.set(
      n.type,
      Object.freeze({
        type: n.type,
        sideEffect: n.side_effect,
        requiresApproval: n.requires_approval,
        params,
        requiredParams: namesWhere(params, (p) => p.required),
        templatableParams: namesWhere(params, (p) => p.templatable),
        branches: Object.freeze([...(n.branches ?? [])]),
      }),
    );
  }

  const triggers = new Map<TriggerType, TriggerSpec>();
  for (const t of file.triggers) {
    if (!isTriggerType(t.type)) continue;
    const config = toParamSpecs(t.config);
    triggers.set(
      t.type,
      Object.freeze({
        type: t.type,
        config,
        requiredConfig: namesWhere(config, (p) => p.required),
      }),
    );
  }

  return Object.freeze({
    nodeTypes: Object.freeze([...nodes.keys()]),
    triggerTypes: Object.freeze([...triggers.keys()]),
    node(type: NodeType): NodeSpec {
      const spec = nodes.get(type);
      if (spec === undefined)
        throw new DomainError('unreachable', `catalog has no node type ${type}`);
      return spec;
    },
    trigger(type: TriggerType): TriggerSpec {
      const spec = triggers.get(type);
      if (spec === undefined)
        throw new DomainError('unreachable', `catalog has no trigger type ${type}`);
      return spec;
    },
  });
}
