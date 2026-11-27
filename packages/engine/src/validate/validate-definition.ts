import type { Catalog, NodeSpec, ParamSpec } from '../catalog/catalog.js';
import { isNodeType, isTriggerType } from '../catalog/catalog.js';
import type { NodeDef, WorkflowDefinition } from '../definition/definition.js';
import { assertNever } from '../assert-never.js';
import { createAjv } from '../schema/json-schema.js';

export type PublishErrorCode =
  | 'invalid_trigger_type'
  | 'missing_trigger_config'
  | 'unknown_trigger_config'
  | 'invalid_cron'
  | 'dangling_entry'
  | 'duplicate_node_id'
  | 'invalid_node_type'
  | 'missing_required_param'
  | 'unknown_param'
  | 'invalid_param_type'
  | 'invalid_enum_value'
  | 'invalid_output_schema'
  | 'invalid_edge'
  | 'dangling_reference';

export type PublishWarningCode = 'approval_path_missing';

export interface PublishIssue<C extends string> {
  readonly code: C;
  /** Dotted path into the definition: `nodes.2.params.to`. */
  readonly path: string;
  readonly message: string;
}

export type PublishError = PublishIssue<PublishErrorCode>;
export type PublishWarning = PublishIssue<PublishWarningCode>;

export type ValidationResult =
  | { readonly ok: true; readonly warnings: readonly PublishWarning[] }
  | {
      readonly ok: false;
      readonly errors: readonly [PublishError, ...PublishError[]];
      readonly warnings: readonly PublishWarning[];
    };

const EDGE_KEYS = ['next', 'on_true', 'on_false'] as const;
type EdgeKey = (typeof EDGE_KEYS)[number];

// Five fields of digits, names (MON, JAN), *, /, - and commas. Never fires: schedule triggers aren't built (D-053).
const CRON_FIELD = /^[0-9A-Za-z*/,-]+$/;

function isJsonObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasType(value: unknown, spec: ParamSpec): boolean {
  switch (spec.type) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'object':
      return isJsonObject(value);
    default:
      return assertNever(spec.type);
  }
}

class IssueList {
  readonly errors: PublishError[] = [];
  readonly warnings: PublishWarning[] = [];

  error(code: PublishErrorCode, path: string, message: string): void {
    this.errors.push(Object.freeze({ code, path, message }));
  }

  warn(code: PublishWarningCode, path: string, message: string): void {
    this.warnings.push(Object.freeze({ code, path, message }));
  }
}

function checkTrigger(def: WorkflowDefinition, catalog: Catalog, issues: IssueList): void {
  const { type } = def.trigger;
  if (!isTriggerType(type)) {
    issues.error('invalid_trigger_type', 'trigger.type', `unknown trigger type "${type}"`);
    return;
  }
  const spec = catalog.trigger(type);
  const config = { secret: def.trigger.secret, cron: def.trigger.cron };
  for (const [key, value] of Object.entries(config)) {
    if (value !== undefined && !spec.config.has(key)) {
      issues.error('unknown_trigger_config', `trigger.${key}`, `a ${type} trigger takes no ${key}`);
    }
  }
  for (const key of spec.requiredConfig) {
    const value = key === 'secret' ? config.secret : key === 'cron' ? config.cron : undefined;
    if (value === undefined || value.trim() === '') {
      issues.error(
        'missing_trigger_config',
        `trigger.${key}`,
        `a ${type} trigger needs a non-empty ${key}`,
      );
    }
  }
  if (type === 'schedule' && config.cron !== undefined && config.cron.trim() !== '') {
    const fields = config.cron.trim().split(/\s+/);
    if (fields.length !== 5 || !fields.every((f) => CRON_FIELD.test(f))) {
      issues.error(
        'invalid_cron',
        'trigger.cron',
        `cron must be five fields, got "${config.cron}"`,
      );
    }
  }
}

function checkOutputSchema(
  schema: Readonly<Record<string, unknown>>,
  path: string,
  issues: IssueList,
): void {
  try {
    // A fresh instance per schema, so two nodes reusing one $id don't collide in Ajv's cache.
    createAjv().compile(schema);
  } catch (err) {
    // Ajv's compile throws only for a schema it can't use, which is exactly what this check reports.
    const reason = err instanceof Error ? err.message : String(err);
    issues.error('invalid_output_schema', path, `output_schema does not compile: ${reason}`);
  }
}

function checkParams(node: NodeDef, spec: NodeSpec, base: string, issues: IssueList): void {
  const params = node.params ?? {};
  for (const name of Object.keys(params)) {
    if (!spec.params.has(name)) {
      issues.error(
        'unknown_param',
        `${base}.params.${name}`,
        `${spec.type} has no param "${name}"`,
      );
    }
  }
  for (const p of spec.params.values()) {
    const path = `${base}.params.${p.name}`;
    const value = Object.hasOwn(params, p.name) ? params[p.name] : undefined;
    if (value === undefined) {
      if (p.required)
        issues.error('missing_required_param', path, `${spec.type} needs param "${p.name}"`);
      continue;
    }
    if (!hasType(value, p)) {
      issues.error('invalid_param_type', path, `param "${p.name}" must be a ${p.type}`);
      continue;
    }
    if (p.required && typeof value === 'string' && value.trim() === '') {
      issues.error('missing_required_param', path, `${spec.type} needs a non-empty "${p.name}"`);
      continue;
    }
    if (typeof value === 'number' && value < 0) {
      // Every number in the catalog is a count or an amount: seconds, amount_usd.
      issues.error('invalid_param_type', path, `param "${p.name}" must not be negative`);
      continue;
    }
    if (p.enum !== null && (typeof value !== 'string' || !p.enum.includes(value))) {
      issues.error(
        'invalid_enum_value',
        path,
        `param "${p.name}" must be one of ${p.enum.join(', ')}`,
      );
    }
  }
  if (spec.type === 'ai' && isJsonObject(params['output_schema'])) {
    checkOutputSchema(params['output_schema'], `${base}.params.output_schema`, issues);
  }
}

function checkEdgeShape(node: NodeDef, spec: NodeSpec, base: string, issues: IssueList): void {
  const branching = spec.branches.length > 0;
  if (branching) {
    if (node.next !== undefined) {
      issues.error(
        'invalid_edge',
        `${base}.next`,
        `${spec.type} routes with ${spec.branches.join(' and ')}, not next`,
      );
    }
    for (const branch of spec.branches) {
      if (node[branch] === undefined) {
        issues.error(
          'invalid_edge',
          `${base}.${branch}`,
          `${spec.type} needs ${branch} (a node id or null)`,
        );
      }
    }
    return;
  }
  for (const key of ['on_true', 'on_false'] as const) {
    if (node[key] !== undefined) {
      issues.error('invalid_edge', `${base}.${key}`, `only a branching node takes ${key}`);
    }
  }
}

function edgesOf(node: NodeDef): { key: EdgeKey; target: string }[] {
  return EDGE_KEYS.flatMap((key) => {
    const target = node[key];
    return typeof target === 'string' ? [{ key, target }] : [];
  });
}

// Sensitive nodes reachable from entry without passing an approval node. Cycles are fine: each node is visited once.
function checkApprovalPaths(
  def: WorkflowDefinition,
  catalog: Catalog,
  byId: ReadonlyMap<string, number>,
  issues: IssueList,
): void {
  const start = byId.get(def.entry);
  if (start === undefined) return;
  const seen = new Set<number>([start]);
  const queue = [start];
  for (let i = 0; i < queue.length; i++) {
    const index = queue[i];
    const node = index === undefined ? undefined : def.nodes[index];
    if (index === undefined || node === undefined) continue;
    if (isNodeType(node.type) && catalog.node(node.type).requiresApproval) {
      issues.warn(
        'approval_path_missing',
        `nodes.${String(index)}`,
        `"${node.id}" can be reached with no approval node before it; the run-time gate will refuse it`,
      );
    }
    if (node.type === 'approval') continue;
    for (const { target } of edgesOf(node)) {
      const next = byId.get(target);
      if (next !== undefined && !seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
}

/**
 * Structural publish validation (D-005): every problem with its own code, in definition order.
 * Cycles are allowed. A sensitive node with no approval on some path is a warning, not an error.
 */
export function validateDefinition(def: WorkflowDefinition, catalog: Catalog): ValidationResult {
  const issues = new IssueList();
  checkTrigger(def, catalog, issues);

  const byId = new Map<string, number>();
  def.nodes.forEach((node, index) => {
    if (!byId.has(node.id)) byId.set(node.id, index);
  });
  if (!byId.has(def.entry)) {
    issues.error('dangling_entry', 'entry', `entry "${def.entry}" is not a node in this workflow`);
  }

  const seenIds = new Set<string>();
  def.nodes.forEach((node, index) => {
    const base = `nodes.${String(index)}`;
    if (seenIds.has(node.id)) {
      issues.error(
        'duplicate_node_id',
        `${base}.id`,
        `node id "${node.id}" is used more than once`,
      );
    }
    seenIds.add(node.id);

    if (isNodeType(node.type)) {
      const spec = catalog.node(node.type);
      checkParams(node, spec, base, issues);
      checkEdgeShape(node, spec, base, issues);
    } else {
      issues.error('invalid_node_type', `${base}.type`, `unknown node type "${node.type}"`);
    }
    for (const { key, target } of edgesOf(node)) {
      if (!byId.has(target)) {
        issues.error(
          'dangling_reference',
          `${base}.${key}`,
          `${key} "${target}" is not a node in this workflow`,
        );
      }
    }
  });

  checkApprovalPaths(def, catalog, byId, issues);

  const warnings = Object.freeze(issues.warnings);
  const [first, ...rest] = issues.errors;
  return first === undefined
    ? { ok: true, warnings }
    : { ok: false, errors: Object.freeze([first, ...rest] as const), warnings };
}
