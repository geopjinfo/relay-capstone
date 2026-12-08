import {
  httpRequestParamProblems,
  withHttpRequestParams,
} from '../executors/http-request-params.js';
import { MAX_DELAY_SECONDS } from '../executors/delay.js';
import { agentTurnSchema } from '../executors/agent.js';
import { readAgentParams, type AgentTool } from '../executors/agent-params.js';
import { sendEmailParamProblems } from '../executors/send-email-params.js';
import { CheckCache, paramsProblem, type CheckLookup } from '../executors/call-operation.js';
import { KNOWLEDGE_BASE_NAME, retrieveParamsProblem } from '../executors/retrieve.js';
import { EVENT_NAME_PATTERN } from '../executors/wait-event.js';
import {
  AIRTABLE_BASE_ID,
  AIRTABLE_FIELDS_MAX,
  AIRTABLE_NAME_MAX,
  badTableName,
} from '../executors/airtable-create-record.js';
import {
  AIRTABLE_FIND_MAX,
  AIRTABLE_MATCH_MAX,
  AIRTABLE_RECORD_ID,
  badMatchName,
} from '../executors/airtable-find-update.js';
import { badName, findLimit, isFirstPartyNodeType } from '../executors/first-party.js';
import { NOTION_ID, propertiesShapeProblem } from '../executors/notion-create-page.js';
import { NOTION_QUERY_MAX, notionMatchShapeProblem } from '../executors/notion-query-update.js';
import {
  rowNumber,
  SHEETS_FIND_MAX,
  SHEETS_ROW_LIMIT,
  sheetsMatchShapeProblem,
} from '../executors/sheets-find-update.js';
import {
  badTabName,
  columnNumber,
  SHEETS_COLUMN,
  SHEETS_COLUMNS_MAX,
  SPREADSHEET_ID,
} from '../executors/sheets-append-row.js';
import { CALLED_WORKFLOW_ID } from '../executors/call-workflow.js';
import type {
  Catalog,
  ExtensionCatalog,
  NodeSpec,
  ParamSpec,
  StepType,
} from '../catalog/catalog.js';
import { FAILURE_TRIGGER, isNodeType, isPackTriggerType } from '../catalog/catalog.js';
import { stepSpec } from '../catalog/step-spec.js';
import {
  checkMatchInputParams,
  MATCH_INPUT_MAX_CASES,
  MATCH_INPUT_MAX_CASES_PER_DEFINITION,
} from '../executors/match-input.js';
import type { NodeDef, WorkflowDefinition } from '../definition/definition.js';
import { assertNever } from '../assert-never.js';
import { checkCron } from '../schedule/cron.js';
import { compileInputSchema, compileOutputSchema, errorFieldPath } from '../schema/json-schema.js';
import { redactionIssues } from '../templates/redaction.js';
import { templateReferences } from '../templates/resolve.js';
import {
  FIXED_DESTINATION_TYPES,
  isSecretRef,
  literalOrigin,
  nodeSecretRefs,
  refAllowedAt,
  SECRET_NAME_PATTERN,
  SECRET_REF_KEY,
  SECRET_REF_PARAMS,
  secretKeySites,
} from '../secrets/secret-ref.js';
import {
  CONNECTION_REF_KEY,
  connectionKeySites,
  connectionRefAllowedAt,
  isConnectionRef,
  nodeConnectionRefs,
} from '../secrets/connection-ref.js';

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
  | 'dangling_reference'
  | 'invalid_template'
  | 'invalid_secret_ref'
  | 'invalid_usage'
  | 'invalid_input_schema'
  | 'invalid_on_failure'
  | 'invalid_redaction'
  | 'invalid_connection_ref'
  | 'invalid_operation'
  | 'invalid_knowledge_base'
  | 'invalid_guards'
  | 'invalid_ai_routes'
  | 'invalid_ai_cache'
  | 'invalid_prompt_ref';

export type PublishWarningCode =
  'approval_path_missing' | 'approval_already_used' | 'limit_not_enforced' | 'ai_token_budget_zero';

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

/**
 * Who signs a webhook (REQ-469, D-1540): Standard Webhooks, the default, or a vendor's own
 * scheme. A vendor can't add X-Relay-Secret, so with a vendor scheme the signature alone is the
 * credential.
 */
export const WEBHOOK_SIGNATURE_SCHEMES = [
  'standard_webhooks',
  'github',
  'stripe',
  'zendesk',
  'intercom',
] as const;

// REQ-224, D-312: Standard Webhooks signing names a secret, so it needs the store; dedupe keys on
// the signed `webhook-id`, so it needs signing and the trigger key table. Under graded both flags
// are off, so a v1 definition can't carry either.
function checkSigning(def: WorkflowDefinition, options: ValidateOptions, issues: IssueList): void {
  const { type, signing_secret: name, dedupe } = def.trigger;
  if (name !== undefined) {
    if (type !== 'webhook') {
      issues.error(
        'unknown_trigger_config',
        'trigger.signing_secret',
        'only a webhook trigger is signed',
      );
    } else if (options.secrets !== true) {
      issues.error(
        'unknown_trigger_config',
        'trigger.signing_secret',
        'signing_secret needs the secrets store (RELAY_SECRETS)',
      );
    } else if (!SECRET_NAME_PATTERN.test(name)) {
      issues.error(
        'invalid_secret_ref',
        'trigger.signing_secret',
        'signing_secret is a secret name: a letter, then letters, digits or _ (at most 64)',
      );
    }
  }
  const scheme = def.trigger.signature_scheme;
  if (scheme !== undefined) {
    if (name === undefined) {
      issues.error(
        'unknown_trigger_config',
        'trigger.signature_scheme',
        'signature_scheme says who signs with signing_secret, so it needs signing_secret',
      );
    } else if (!WEBHOOK_SIGNATURE_SCHEMES.some((s) => s === scheme)) {
      issues.error(
        'unknown_trigger_config',
        'trigger.signature_scheme',
        `signature_scheme is one of ${WEBHOOK_SIGNATURE_SCHEMES.join(', ')}`,
      );
    }
  }
  if (dedupe !== undefined) {
    if (name === undefined) {
      issues.error(
        'unknown_trigger_config',
        'trigger.dedupe',
        'dedupe keys on the signed webhook-id, so it needs signing_secret',
      );
    } else if (options.webhookDedupe !== true) {
      issues.error(
        'unknown_trigger_config',
        'trigger.dedupe',
        'dedupe needs trigger keys (RELAY_TRIGGER_IDEMPOTENCY)',
      );
    }
  }
}

const SCHEDULE_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  overlap: ['skip', 'allow'],
  catch_up: ['once', 'none'],
};

/**
 * v2 schedule settings (REQ-233, D-325). With schedules on, a schedule's cron and zone are
 * checked by the same code that computes fire times, so anything publish accepts can fire. With
 * them off (graded), the new keys are refused and the v1 field check stands.
 */
function checkSchedule(def: WorkflowDefinition, options: ValidateOptions, issues: IssueList): void {
  const { type, cron, timezone } = def.trigger;
  const extra = { timezone, overlap: def.trigger.overlap, catch_up: def.trigger.catch_up };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) continue;
    if (type !== 'schedule') {
      issues.error(
        'unknown_trigger_config',
        `trigger.${key}`,
        `only a schedule trigger takes ${key}`,
      );
    } else if (options.schedules !== true) {
      issues.error(
        'unknown_trigger_config',
        `trigger.${key}`,
        `${key} needs schedules (RELAY_SCHEDULES)`,
      );
    } else {
      const allowed = SCHEDULE_OPTIONS[key];
      if (allowed !== undefined && !allowed.includes(value)) {
        issues.error(
          'invalid_enum_value',
          `trigger.${key}`,
          `${key} must be one of ${allowed.join(', ')}`,
        );
      }
    }
  }
  if (
    type !== 'schedule' ||
    options.schedules !== true ||
    cron === undefined ||
    cron.trim() === ''
  ) {
    return;
  }
  const problem = checkCron(cron, timezone ?? 'UTC');
  // A zone is part of when a cron fires, so a bad one is invalid_cron too, at its own path.
  if (problem !== null) issues.error('invalid_cron', `trigger.${problem.field}`, problem.message);
}

export const TRIGGER_PRIORITIES: readonly string[] = ['high', 'normal'];

// REQ-265, D-404: priority is a queue credit, so it needs the flag; under graded it is off, so a
// v1 definition can't carry it. Any trigger type may set it.
function checkPriority(def: WorkflowDefinition, options: ValidateOptions, issues: IssueList): void {
  const { priority } = def.trigger;
  if (priority === undefined) return;
  if (options.priority !== true) {
    issues.error('unknown_trigger_config', 'trigger.priority', 'priority needs RELAY_PRIORITY');
  } else if (!TRIGGER_PRIORITIES.includes(priority)) {
    issues.error(
      'invalid_enum_value',
      'trigger.priority',
      `priority must be one of ${TRIGGER_PRIORITIES.join(', ')}`,
    );
  }
}

export const CONCURRENCY_LIMIT_MAX = 1000;
export const CONCURRENCY_KEY_MAX_CHARS = 200;

// REQ-264, D-1694: a concurrency key is a queue rule, so it needs the flag, and under graded it is
// off. The key is read once when the run starts, before any step has run, so only trigger.body
// paths can be in it.
function checkConcurrency(
  def: WorkflowDefinition,
  options: ValidateOptions,
  issues: IssueList,
): void {
  const { concurrency } = def.trigger;
  if (concurrency === undefined) return;
  if (options.concurrencyKeys !== true) {
    issues.error(
      'unknown_trigger_config',
      'trigger.concurrency',
      'concurrency needs RELAY_CONCURRENCY_KEYS',
    );
    return;
  }
  const { key, limit } = concurrency;
  if (!Number.isInteger(limit) || limit < 1 || limit > CONCURRENCY_LIMIT_MAX) {
    issues.error(
      'invalid_param_type',
      'trigger.concurrency.limit',
      `limit must be an integer from 1 to ${String(CONCURRENCY_LIMIT_MAX)}`,
    );
  }
  checkQueueKey(key, 'trigger.concurrency.key', issues);
}

/** A concurrency or throttle key: 1..200 characters, literal or trigger.body paths only. */
function checkQueueKey(key: string, path: string, issues: IssueList): void {
  if (key.trim() === '' || key.length > CONCURRENCY_KEY_MAX_CHARS) {
    issues.error(
      'invalid_param_type',
      path,
      `key must be 1 to ${String(CONCURRENCY_KEY_MAX_CHARS)} characters`,
    );
    return;
  }
  for (const ref of templateReferences(key)) {
    if (ref.kind === 'trigger') continue;
    issues.error(
      'invalid_template',
      path,
      ref.kind === 'not_a_path'
        ? `template ${ref.raw} is not a path lookup`
        : `template ${ref.raw} must start with trigger.body: the key is read before any step runs`,
    );
  }
}

export const THROTTLE_LIMIT_MAX = 10_000;
export const THROTTLE_PERIOD_SECONDS_MAX = 86_400;

// REQ-266, D-1697: like concurrency, a queue rule behind its flag. The window is whole seconds,
// one second to a day, so the bucket's millisecond period fits an integer column.
function checkThrottle(def: WorkflowDefinition, options: ValidateOptions, issues: IssueList): void {
  const { throttle } = def.trigger;
  if (throttle === undefined) return;
  if (options.throttleKeys !== true) {
    issues.error(
      'unknown_trigger_config',
      'trigger.throttle',
      'throttle needs RELAY_THROTTLE_KEYS',
    );
    return;
  }
  const { key, limit, period_seconds: period } = throttle;
  if (!Number.isInteger(limit) || limit < 1 || limit > THROTTLE_LIMIT_MAX) {
    issues.error(
      'invalid_param_type',
      'trigger.throttle.limit',
      `limit must be an integer from 1 to ${String(THROTTLE_LIMIT_MAX)}`,
    );
  }
  if (!Number.isInteger(period) || period < 1 || period > THROTTLE_PERIOD_SECONDS_MAX) {
    issues.error(
      'invalid_param_type',
      'trigger.throttle.period_seconds',
      `period_seconds must be an integer from 1 to ${String(THROTTLE_PERIOD_SECONDS_MAX)}`,
    );
  }
  checkQueueKey(key, 'trigger.throttle.key', issues);
}

/** An ai step's masking rules (REQ-571): real paths under the template roots, known patterns. */
function checkRedaction(def: WorkflowDefinition, issues: IssueList): void {
  if (def.redaction === undefined) return;
  const ids = def.nodes.map((n) => n.id);
  for (const issue of redactionIssues(def.redaction, ids)) {
    issues.error('invalid_redaction', issue.path, issue.message);
  }
}

/** Checks the handler reference independently of its trigger (REQ-238). */
function checkFailureRouting(
  def: WorkflowDefinition,
  options: ValidateOptions,
  issues: IssueList,
): void {
  const target = def.on_failure;
  if (target === undefined) return;
  if (options.failureRouting !== true) {
    issues.error('invalid_on_failure', 'on_failure', 'on_failure needs RELAY_FAILURE_ROUTING');
  } else if (def.trigger.type === FAILURE_TRIGGER) {
    issues.error(
      'invalid_on_failure',
      'on_failure',
      `an ${FAILURE_TRIGGER} workflow can't name its own handler; a failed handler run is a dead letter`,
    );
  } else if (target.workflow_id === def.id) {
    issues.error(
      'invalid_on_failure',
      'on_failure.workflow_id',
      'a workflow cannot be its own failure handler',
    );
  }
}

/** The gateway's own rule for a route name (REQ-415), so publish refuses what it would. */
const ROUTE_NAME = /^[a-z][a-z0-9-]{0,39}$/;
/** More than a workflow could need; keeps a snapshot's block small. */
export const MAX_AI_ROUTES = 100;

/** Which route each ai node calls: a v2 field, refused unless its flag is on (REQ-416). */
function checkAiRoutes(def: WorkflowDefinition, options: ValidateOptions, issues: IssueList): void {
  const routes = def.ai_routes;
  if (routes === undefined) return;
  if (options.aiRoutes !== true) {
    issues.error('invalid_ai_routes', 'ai_routes', 'ai_routes needs RELAY_PROVIDER_CONNECTIONS');
    return;
  }
  const entries = Object.entries(routes);
  if (entries.length > MAX_AI_ROUTES) {
    issues.error('invalid_ai_routes', 'ai_routes', `at most ${String(MAX_AI_ROUTES)} entries`);
    return;
  }
  const aiNodes = new Set(def.nodes.filter((n) => n.type === 'ai').map((n) => n.id));
  for (const [nodeId, route] of entries) {
    const path = `ai_routes.${nodeId}`;
    if (!aiNodes.has(nodeId)) {
      issues.error('invalid_ai_routes', path, `"${nodeId}" is not an ai node in this workflow`);
    } else if (!ROUTE_NAME.test(route)) {
      issues.error(
        'invalid_ai_routes',
        path,
        'a route name is a lowercase letter, then lowercase letters, digits or -, at most 40',
      );
    }
  }
}

/** `ai_cache`: a v2 field, refused unless its flag is on (REQ-422). */
function checkAiCache(def: WorkflowDefinition, options: ValidateOptions, issues: IssueList): void {
  if (def.ai_cache === undefined || options.aiCache === true) return;
  issues.error('invalid_ai_cache', 'ai_cache', 'ai_cache needs RELAY_AI_CACHE');
}

/**
 * An agent node needs its own flag, and its tools and turn schema must be usable as written
 * (REQ-286). The input guard doesn't check agent turns yet, so a guarded workflow can't have one.
 */
function checkAgent(
  def: WorkflowDefinition,
  node: NodeDef,
  base: string,
  options: ValidateOptions,
  issues: IssueList,
): void {
  if (options.agentNode !== true) {
    issues.error('invalid_node_type', `${base}.type`, 'the agent node needs RELAY_AGENT_NODE');
    return;
  }
  if (def.guards !== undefined) {
    issues.error(
      'invalid_guards',
      'guards',
      'guards do not cover agent steps yet; remove one or the other',
    );
  }
  const params = node.params ?? {};
  const { problems, agent } = readAgentParams(params);
  for (const problem of problems)
    issues.error('invalid_param_type', `${base}.params.${problem.path}`, problem.message);
  if (agent !== null) checkAgentMcp(agent.tools, base, options, issues);
  const schema = params['output_schema'];
  if (agent === null || !isJsonObject(schema)) return;
  // Every tool's schema and the result's sit in one schema per turn; it must compile as one.
  const turn = compileOutputSchema(agentTurnSchema(agent.tools, schema, false));
  if (!turn.ok) {
    issues.error(
      'invalid_output_schema',
      `${base}.params.tools`,
      `the tools and output_schema don't compile together: ${turn.reason}`,
    );
  }
}

/**
 * An MCP tool needs its flag, and publish refuses one whose connection is missing, disabled, of
 * another type, or doesn't allow the tool (REQ-470): that run could only fail at the call.
 */
function checkAgentMcp(
  tools: readonly AgentTool[],
  base: string,
  options: ValidateOptions,
  issues: IssueList,
): void {
  for (const tool of tools) {
    if (tool.kind !== 'mcp') continue;
    const at = `${base}.params.tools.${tool.name}.mcp`;
    if (options.mcpTools !== true) {
      issues.error('invalid_param_type', at, 'MCP tools need RELAY_MCP_CLIENT');
      continue;
    }
    const known = options.mcpConnections;
    if (known === undefined) continue;
    if (known === 'unread') {
      issues.error(
        'invalid_connection_ref',
        `${at}.connection`,
        'publish could not read the workflow to check its MCP connections; try again',
      );
      continue;
    }
    const view = known[tool.connection] ?? null;
    if (view === null) {
      issues.error(
        'invalid_connection_ref',
        `${at}.connection`,
        `connection ${tool.connection} is missing or disabled`,
      );
    } else if (view.type !== 'mcp') {
      issues.error(
        'invalid_connection_ref',
        `${at}.connection`,
        `connection ${tool.connection} is not an mcp connection`,
      );
    } else if (!view.tools.includes(tool.tool)) {
      issues.error(
        'invalid_connection_ref',
        `${at}.tool`,
        `connection ${tool.connection} doesn't allow the tool ${tool.tool}; add it to its tools`,
      );
    }
  }
}

/** The input guard is a v2 field: refused unless its flag is on (REQ-499). */
function checkGuards(def: WorkflowDefinition, options: ValidateOptions, issues: IssueList): void {
  if (def.guards !== undefined && options.aiInputGuard !== true) {
    issues.error('invalid_guards', 'guards', 'guards needs RELAY_AI_INPUT_GUARD');
  }
}

function checkTrigger(
  def: WorkflowDefinition,
  catalog: Catalog,
  options: ValidateOptions,
  issues: IssueList,
): void {
  const { type, ...fields } = def.trigger;
  if (type === FAILURE_TRIGGER) {
    if (options.failureRouting !== true) {
      issues.error(
        'unknown_trigger_config',
        'trigger.type',
        'on_failure needs RELAY_FAILURE_ROUTING',
      );
    }
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined) {
        issues.error(
          'unknown_trigger_config',
          `trigger.${key}`,
          `an ${type} trigger takes no ${key}`,
        );
      }
    }
    return;
  }
  if (!isPackTriggerType(type)) {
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
  const compiled = compileOutputSchema(schema);
  if (!compiled.ok) {
    issues.error(
      'invalid_output_schema',
      path,
      `output_schema does not compile: ${compiled.reason}`,
    );
  }
}

function checkParams(
  node: NodeDef,
  spec: NodeSpec<StepType>,
  base: string,
  issues: IssueList,
  options: ValidateOptions,
): void {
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
    if (spec.type === 'delay' && p.name === 'seconds' && typeof value === 'number') {
      if (value > MAX_DELAY_SECONDS) {
        issues.error(
          'invalid_param_type',
          path,
          `param "seconds" must be at most ${String(MAX_DELAY_SECONDS)} (30 days)`,
        );
        continue;
      }
    }
    if (
      spec.type === 'call_workflow' &&
      p.name === 'workflow_id' &&
      typeof value === 'string' &&
      !CALLED_WORKFLOW_ID.test(value)
    ) {
      issues.error(
        'invalid_param_type',
        path,
        'param "workflow_id" must be a workflow id: 1 to 60 letters, digits, _ or -, starting with a letter or digit',
      );
      continue;
    }
    if (
      (spec.type === 'wait_event' || spec.type === 'call_workflow') &&
      p.name === 'timeout_seconds' &&
      typeof value === 'number'
    ) {
      // At least a second: a zero wait would time out before any sender could answer.
      if (value < 1 || value > MAX_DELAY_SECONDS) {
        issues.error(
          'invalid_param_type',
          path,
          `param "timeout_seconds" must be between 1 and ${String(MAX_DELAY_SECONDS)} (30 days)`,
        );
        continue;
      }
    }
    if (
      spec.type === 'wait_event' &&
      p.name === 'event' &&
      typeof value === 'string' &&
      !EVENT_NAME_PATTERN.test(value)
    ) {
      issues.error(
        'invalid_param_type',
        path,
        'param "event" must be 1 to 128 letters, digits, dots, colons, dashes or underscores, starting with a letter or digit',
      );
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
  if (
    (spec.type === 'ai' || spec.type === 'code' || spec.type === 'agent') &&
    isJsonObject(params['output_schema'])
  ) {
    checkOutputSchema(params['output_schema'], `${base}.params.output_schema`, issues);
  }
  if (spec.type === 'code') checkCodeSource(params, `${base}.params.source`, issues, options);
}

/** A code step's program is checked once here, so a run never starts one that can't compile. */
function checkCodeSource(
  params: Readonly<Record<string, unknown>>,
  path: string,
  issues: IssueList,
  options: ValidateOptions,
): void {
  const source = params['source'];
  const language = params['language'];
  if (typeof source !== 'string' || (language !== 'javascript' && language !== 'typescript')) {
    return; // already reported by the param checks
  }
  if (new TextEncoder().encode(source).length > MAX_CODE_SOURCE_BYTES) {
    issues.error(
      'invalid_param_type',
      path,
      `param "source" must be at most ${String(MAX_CODE_SOURCE_BYTES / 1024)} KB`,
    );
    return;
  }
  const problem = options.codeSyntax?.(source, language) ?? null;
  if (problem === null) return;
  issues.error(
    'invalid_param_type',
    path,
    problem.kind === 'syntax' ? `source does not compile: ${problem.message}` : problem.message,
  );
}

function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  // Values only: keys are never resolved at run time (resolveDeep).
  if (isJsonObject(value)) return Object.values(value).flatMap(stringsIn);
  return [];
}

// Runs the run-time template reader over each templatable param, so a reference that can only
// fail at run time fails publish instead (the pack validator rejects unknown node refs too).
function checkTemplates(
  node: NodeDef,
  spec: NodeSpec<StepType>,
  base: string,
  nodeIds: ReadonlyMap<string, number>,
  issues: IssueList,
): void {
  const params = node.params ?? {};
  for (const name of spec.templatableParams) {
    if (!Object.hasOwn(params, name)) continue;
    const path = `${base}.params.${name}`;
    for (const text of stringsIn(params[name])) {
      for (const ref of templateReferences(text)) {
        switch (ref.kind) {
          case 'trigger':
            break;
          case 'node':
            if (!nodeIds.has(ref.nodeId)) {
              issues.error(
                'dangling_reference',
                path,
                `template ${ref.raw} names node "${ref.nodeId}", which is not in this workflow`,
              );
            }
            break;
          case 'not_a_path':
            issues.error('invalid_template', path, `template ${ref.raw} is not a path lookup`);
            break;
          case 'bad_root':
            issues.error(
              'invalid_template',
              path,
              `template ${ref.raw} must start with trigger.body or nodes.<id>.output`,
            );
            break;
          default:
            assertNever(ref);
        }
      }
    }
  }
}

// With the secrets store on (REQ-223, D-311), `{"$secret": "NAME"}` is a reference. One that is
// malformed, or sits where it would never resolve, fails publish rather than going out as a
// literal object. With it off, a definition is v1 data and an object with a `$secret` key is sent
// as written.
function checkSecretRefs(node: NodeDef, base: string, issues: IssueList): void {
  // A secret goes only to the host the author wrote: no template may reach the URL's origin.
  if (
    nodeSecretRefs(node).length > 0 &&
    !FIXED_DESTINATION_TYPES.has(node.type) &&
    literalOrigin(node.params?.['url']) === null
  ) {
    issues.error(
      'invalid_secret_ref',
      `${base}.params.url`,
      'a node that sends a secret needs a literal http(s) scheme and host in url, with any template only after the path starts',
    );
  }
  for (const { path, value } of secretKeySites(node.params ?? {})) {
    const at = `${base}.params.${path.join('.')}`;
    if (!isSecretRef(value)) {
      issues.error(
        'invalid_secret_ref',
        at,
        `a secret reference is {"${SECRET_REF_KEY}": "NAME"} and nothing else, NAME a letter then letters, digits or _ (at most 64)`,
      );
    } else if (!refAllowedAt(node.type, path)) {
      const where = Object.entries(SECRET_REF_PARAMS)
        .map(([type, params]) => `${type} ${(params ?? []).join(' values and ')}`)
        .join('; ');
      issues.error(
        'invalid_secret_ref',
        at,
        `a secret reference can only be a value in ${where}; it would be sent as written here`,
      );
    }
  }
}

// With connections on (REQ-460, D-1272), `{"$connection": "NAME"}` is a reference: only an
// http_request header value on a node whose URL keeps a literal origin, so the worker's check
// against the connection's allowed origins sees the host the author wrote, or a call_operation
// auth value, whose origin is the pinned operation's server (D-1516).
function checkConnectionRefs(node: NodeDef, base: string, issues: IssueList): void {
  // call_operation's origin is the pinned operation's server, which no template can reach.
  if (
    node.type === 'http_request' &&
    nodeConnectionRefs(node).length > 0 &&
    literalOrigin(node.params?.['url']) === null
  ) {
    issues.error(
      'invalid_connection_ref',
      `${base}.params.url`,
      'a node that uses a connection needs a literal http(s) scheme and host in url, with any template only after the path starts',
    );
  }
  // The client sends header names lower-cased, last one winning, so a second spelling of a
  // connection's header could replace the credential with a value the author chose (REQ-465).
  const sites = nodeConnectionRefs(node);
  // One group per node type (connectionRefGroup), so the first site names it.
  const group = sites[0]?.group ?? 'headers';
  const headers = node.params?.[group];
  if (sites.length > 0 && typeof headers === 'object' && headers !== null) {
    const owned = new Set(sites.map((s) => s.header.toLowerCase()));
    const names = Object.keys(headers);
    for (const name of names) {
      const lower = name.toLowerCase();
      if (!owned.has(lower)) continue;
      const spellings = names.filter((n) => n.toLowerCase() === lower);
      if (spellings.length < 2) continue;
      // Point at what the author added: a plain value, else every reference after the first.
      const value: unknown = Reflect.get(headers, name);
      if (
        isConnectionRef(value) &&
        spellings.find((n) => isConnectionRef(Reflect.get(headers, n))) === name
      )
        continue;
      issues.error(
        'invalid_connection_ref',
        `${base}.params.${group}.${name}`,
        `${name} repeats a header a connection fills, in another case; keep only the reference`,
      );
    }
  }
  for (const { path, value } of connectionKeySites(node.params ?? {})) {
    const at = `${base}.params.${path.join('.')}`;
    if (!isConnectionRef(value)) {
      issues.error(
        'invalid_connection_ref',
        at,
        `a connection reference is {"${CONNECTION_REF_KEY}": "NAME"} and nothing else, NAME a letter then letters, digits or _ (at most 64)`,
      );
    } else if (!connectionRefAllowedAt(node.type, path)) {
      issues.error(
        'invalid_connection_ref',
        at,
        'a connection reference can only be an http_request header value or a call_operation or first-party step auth value; it would be sent as written here',
      );
    }
  }
}

const hasTemplate = (value: unknown): boolean =>
  typeof value === 'string'
    ? value.includes('{{')
    : Array.isArray(value)
      ? value.some(hasTemplate)
      : typeof value === 'object' && value !== null && Object.values(value).some(hasTemplate);

// REQ-494 (D-1517): the pinned operation must be in the workspace with the method the node
// names, and values with no template must already pass its params check, so a step that can
// only fail is caught at publish. A templated value is checked when the step runs.
/** The knowledge base a retrieve node names, when it is a literal name. */
export function retrieveKnowledgeBaseOf(node: NodeDef): string | null {
  if (node.type !== 'retrieve') return null;
  const kb = node.params?.['knowledge_base'];
  return typeof kb === 'string' && KNOWLEDGE_BASE_NAME.test(kb) ? kb : null;
}

// The executor's own checks on the literal values; a templated query is checked when it renders.
function checkRetrieve(
  node: NodeDef,
  base: string,
  options: ValidateOptions,
  issues: IssueList,
): void {
  const params = node.params ?? {};
  const query = params['query'];
  const literal = hasTemplate(query) ? { ...params, query: 'x' } : params;
  const problem = retrieveParamsProblem(literal);
  if (problem !== null) {
    // A missing or blank param, or one of the wrong JSON type, already has its own error.
    const value = params[problem.param];
    const typed = problem.param === 'top_k' ? typeof value === 'number' : typeof value === 'string';
    if (typed && !(typeof value === 'string' && value.trim() === ''))
      issues.error('invalid_param_type', `${base}.params.${problem.param}`, problem.message);
    return;
  }
  const kb = retrieveKnowledgeBaseOf(node);
  if (kb !== null && options.knowledgeBases?.get(kb) === false)
    issues.error(
      'invalid_knowledge_base',
      `${base}.params.knowledge_base`,
      `knowledge base ${kb} does not exist in this workspace; make it at /knowledge-bases first`,
    );
}

function checkPinnedOperation(
  node: NodeDef,
  base: string,
  options: ValidateOptions,
  issues: IssueList,
): void {
  const pin = pinnedOperationOf(node);
  if (pin === null || options.operations === undefined) return;
  const op = options.operations.get(operationKey(pin.integration, pin.version, pin.operation));
  if (op === undefined) return;
  const label = `${pin.integration} v${String(pin.version)} ${pin.operation}`;
  if (op === null) {
    issues.error(
      'invalid_operation',
      `${base}.params.operation`,
      `${label} is not imported in this workspace; pick an operation again`,
    );
    return;
  }
  const method = node.params?.['method'];
  if (typeof method === 'string' && op.method.toUpperCase() !== method) {
    issues.error(
      'invalid_operation',
      `${base}.params.method`,
      `${label} is ${op.method.toUpperCase()}, not ${method}`,
    );
    return;
  }
  const checks = options.operationChecks ?? new CheckCache(2);
  if (!checks.get(op.paramsCheck).ok || !checks.get(op.outputCheck).ok) {
    issues.error(
      'invalid_operation',
      `${base}.params.operation`,
      `${label} has a stored check that can't be compiled; import the spec again`,
    );
    return;
  }
  const params = node.params ?? {};
  if (['path', 'query', 'header', 'body'].some((g) => hasTemplate(params[g]))) return;
  const verdict = paramsProblem(checks, op.paramsCheck, params);
  if (verdict.kind === 'fails')
    issues.error(
      'invalid_operation',
      `${base}.params`,
      `${label}: the values fail the operation's params check: ${verdict.message}`,
    );
}

// call_operation's `auth` holds credentials, so only connection references belong there: a
// literal or templated value would put a credential in the definition or the run's data (D-1516).
// A `header` that names an auth header in another case would be replaced by it, so it's refused.
function checkOperationAuth(
  node: NodeDef,
  base: string,
  options: ValidateOptions,
  issues: IssueList,
): void {
  const auth = node.params?.['auth'];
  if (auth === undefined) return;
  if (options.connections !== true) {
    issues.error(
      'invalid_connection_ref',
      `${base}.params.auth`,
      'auth fills headers from connections, which needs RELAY_CONNECTIONS',
    );
    return;
  }
  if (typeof auth !== 'object' || auth === null || Array.isArray(auth)) return;
  for (const [name, value] of Object.entries(auth)) {
    if (!isConnectionRef(value))
      issues.error(
        'invalid_connection_ref',
        `${base}.params.auth.${name}`,
        node.type === 'slack_message'
          ? `auth values are connection references, {"${CONNECTION_REF_KEY}": "NAME"}`
          : `auth values are connection references, {"${CONNECTION_REF_KEY}": "NAME"}; put other headers in header`,
      );
  }
  const header = node.params?.['header'];
  if (typeof header !== 'object' || header === null || Array.isArray(header)) return;
  const owned = new Set(Object.keys(auth).map((k) => k.toLowerCase()));
  for (const name of Object.keys(header))
    if (owned.has(name.toLowerCase()))
      issues.error(
        'invalid_connection_ref',
        `${base}.params.header.${name}`,
        `${name} is a header auth fills from a connection; keep it in auth only`,
      );
}

const FIRST_PARTY_CREDENTIAL: Readonly<Record<string, string>> = {
  slack_message:
    'slack_message sends one credential, as auth.authorization from a bearer connection',
  sheets_append_row:
    'sheets_append_row sends one credential, as auth.authorization from an OAuth2 or bearer connection',
  airtable_create_record:
    'airtable_create_record sends one credential, as auth.authorization from a bearer connection holding a personal access token',
  notion_create_page:
    'notion_create_page sends one credential, as auth.authorization from a bearer or OAuth2 connection holding a Notion integration token',
  airtable_find_records:
    'airtable_find_records sends one credential, as auth.authorization from a bearer connection holding a personal access token',
  airtable_update_record:
    'airtable_update_record sends one credential, as auth.authorization from a bearer connection holding a personal access token',
  notion_query_pages:
    'notion_query_pages sends one credential, as auth.authorization from a bearer or OAuth2 connection holding a Notion integration token',
  notion_update_page:
    'notion_update_page sends one credential, as auth.authorization from a bearer or OAuth2 connection holding a Notion integration token',
  sheets_find_rows:
    'sheets_find_rows sends one credential, as auth.authorization from an OAuth2 or bearer connection',
  sheets_update_row:
    'sheets_update_row sends one credential, as auth.authorization from an OAuth2 or bearer connection',
};

// First-party steps send one credential, always as Authorization (REQ-487, D-1535, D-1536): the
// same refs-only rule as call_operation's auth, plus exactly that one header.
function checkFirstPartyAuth(
  node: NodeDef,
  base: string,
  options: ValidateOptions,
  issues: IssueList,
): void {
  const auth = node.params?.['auth'];
  if (typeof auth !== 'object' || auth === null || Array.isArray(auth)) return;
  const names = Object.keys(auth);
  if (
    options.connections === true &&
    (names.length !== 1 || names[0]?.toLowerCase() !== 'authorization')
  ) {
    issues.error(
      'invalid_connection_ref',
      `${base}.params.auth`,
      FIRST_PARTY_CREDENTIAL[node.type] ?? 'one credential, as auth.authorization',
    );
    return;
  }
  checkOperationAuth(node, base, options, issues);
}

// An Airtable record's literal parts are checked now, so a typo fails publish, not every run
// (REQ-473, D-1537). Field names never render; templated ids and values are checked when they do.
function checkAirtableRecord(node: NodeDef, base: string, issues: IssueList): void {
  const id = node.params?.['base_id'];
  if (typeof id === 'string' && !id.includes('{{') && !AIRTABLE_BASE_ID.test(id.trim()))
    issues.error(
      'invalid_param_type',
      `${base}.params.base_id`,
      'base_id is not an Airtable base id (app and 14 letters or digits)',
    );
  const table = node.params?.['table'];
  if (typeof table === 'string' && !table.includes('{{') && badTableName(table))
    issues.error(
      'invalid_param_type',
      `${base}.params.table`,
      'table is not an Airtable table id or name',
    );
  const fields = node.params?.['fields'];
  if (!isJsonObject(fields)) return;
  const names = Object.keys(fields);
  if (names.length === 0 || names.length > AIRTABLE_FIELDS_MAX)
    issues.error(
      'invalid_param_type',
      `${base}.params.fields`,
      `fields names 1 to ${String(AIRTABLE_FIELDS_MAX)} fields`,
    );
  for (const name of names)
    if (badName(name, AIRTABLE_NAME_MAX))
      issues.error(
        'invalid_param_type',
        `${base}.params.fields`,
        `${name.slice(0, 40)} is not an Airtable field name`,
      );
}

// The match's names go inside formula braces, so they are checked now; values may be templates,
// checked again once they render (REQ-473 part three, D-1539).
function checkAirtableMatch(node: NodeDef, base: string, issues: IssueList): void {
  const match = node.params?.['match'];
  if (!isJsonObject(match)) return;
  const names = Object.keys(match);
  if (names.length === 0 || names.length > AIRTABLE_MATCH_MAX)
    issues.error(
      'invalid_param_type',
      `${base}.params.match`,
      `match names 1 to ${String(AIRTABLE_MATCH_MAX)} fields`,
    );
  for (const [name, value] of Object.entries(match)) {
    if (badMatchName(name))
      issues.error(
        'invalid_param_type',
        `${base}.params.match`,
        `${name.slice(0, 40)} is not a field name a formula can hold (no braces)`,
      );
    else if (typeof value === 'object' && value !== null)
      issues.error(
        'invalid_param_type',
        `${base}.params.match.${name}`,
        'a match value is text, a number, true/false or a template',
      );
  }
  const limit = node.params?.['limit'];
  if (
    typeof limit === 'number' &&
    (!Number.isInteger(limit) || limit < 1 || limit > AIRTABLE_FIND_MAX)
  )
    issues.error(
      'invalid_param_type',
      `${base}.params.limit`,
      `limit is a whole number from 1 to ${String(AIRTABLE_FIND_MAX)}`,
    );
}

function checkAirtableRecordId(node: NodeDef, base: string, issues: IssueList): void {
  const id = node.params?.['record_id'];
  if (typeof id === 'string' && !id.includes('{{') && !AIRTABLE_RECORD_ID.test(id.trim()))
    issues.error(
      'invalid_param_type',
      `${base}.params.record_id`,
      'record_id is not an Airtable record id (rec and 14 letters or digits)',
    );
}

// A Notion page's literal id and its property shorthand are checked now (REQ-473, D-1538); values
// inside may be templates, checked again when they render.
function checkNotionPage(node: NodeDef, base: string, issues: IssueList): void {
  const id = node.params?.['data_source_id'];
  if (typeof id === 'string' && !id.includes('{{') && !NOTION_ID.test(id.trim()))
    issues.error(
      'invalid_param_type',
      `${base}.params.data_source_id`,
      'data_source_id is not a Notion id',
    );
  const properties = node.params?.['properties'];
  if (!isJsonObject(properties)) return;
  const problem = propertiesShapeProblem(properties);
  if (problem !== null) issues.error('invalid_param_type', `${base}.params.properties`, problem);
}

// A Notion query's literal source id, match shape and limit, and an update's literal page id and
// property shorthand, are checked now (REQ-473 part four, D-1660); values may be templates.
function checkNotionQueryUpdate(node: NodeDef, base: string, issues: IssueList): void {
  const key = node.type === 'notion_query_pages' ? 'data_source_id' : 'page_id';
  const id = node.params?.[key];
  if (typeof id === 'string' && !id.includes('{{') && !NOTION_ID.test(id.trim()))
    issues.error('invalid_param_type', `${base}.params.${key}`, `${key} is not a Notion id`);
  if (node.type === 'notion_update_page') {
    const properties = node.params?.['properties'];
    if (!isJsonObject(properties)) return;
    const problem = propertiesShapeProblem(properties);
    if (problem !== null) issues.error('invalid_param_type', `${base}.params.properties`, problem);
    return;
  }
  const match = node.params?.['match'];
  if (isJsonObject(match)) {
    const problem = notionMatchShapeProblem(match);
    if (problem !== null) issues.error('invalid_param_type', `${base}.params.match`, problem);
  }
  const limit = node.params?.['limit'];
  if (
    typeof limit === 'number' &&
    (!Number.isInteger(limit) || limit < 1 || limit > NOTION_QUERY_MAX)
  )
    issues.error(
      'invalid_param_type',
      `${base}.params.limit`,
      `limit is a whole number from 1 to ${String(NOTION_QUERY_MAX)}`,
    );
}

// A Sheets find's match columns, scan and limit, and an update's literal row, are checked now
// (REQ-473 part five, D-1661); values and a templated row are checked again when they render.
function checkSheetsFindUpdate(node: NodeDef, base: string, issues: IssueList): void {
  const row = node.params?.['row'];
  if (typeof row === 'string' && !row.includes('{{') && rowNumber(row, null) === null)
    issues.error(
      'invalid_param_type',
      `${base}.params.row`,
      `row is a row number from 1 to ${String(SHEETS_ROW_LIMIT)}`,
    );
  if (node.type !== 'sheets_find_rows') return;
  const match = node.params?.['match'];
  if (isJsonObject(match)) {
    const problem = sheetsMatchShapeProblem(match);
    if (problem !== null) issues.error('invalid_param_type', `${base}.params.match`, problem);
    const last = node.params?.['last_column'];
    const width = columnNumber(typeof last === 'string' && SHEETS_COLUMN.test(last) ? last : 'Z');
    for (const [key, value] of Object.entries(match)) {
      if (typeof value === 'object')
        issues.error(
          'invalid_param_type',
          `${base}.params.match.${key}`,
          value === null
            ? 'a match value is never null; use "" to match an empty cell'
            : 'a match value is text, a number, true/false or a template',
        );
      else if (SHEETS_COLUMN.test(key) && columnNumber(key) > width)
        issues.error(
          'invalid_param_type',
          `${base}.params.match.${key}`,
          `${key} sits past last_column; the find reads columns A to ${typeof last === 'string' ? last : 'Z'}`,
        );
    }
  }
  const limit = node.params?.['limit'];
  if (typeof limit === 'number' && findLimit(limit, SHEETS_FIND_MAX) === null)
    issues.error(
      'invalid_param_type',
      `${base}.params.limit`,
      `limit is a whole number from 1 to ${String(SHEETS_FIND_MAX)}`,
    );
  const first = node.params?.['first_row'];
  if (typeof first === 'number' && rowNumber(first, null) === null)
    issues.error(
      'invalid_param_type',
      `${base}.params.first_row`,
      `first_row is a row number from 1 to ${String(SHEETS_ROW_LIMIT)}`,
    );
  const last = node.params?.['last_column'];
  if (typeof last === 'string' && !SHEETS_COLUMN.test(last))
    issues.error(
      'invalid_param_type',
      `${base}.params.last_column`,
      'last_column is a column letter, A to ZZ',
    );
}

// A row's cells, keyed by column letter (REQ-487 part two, D-1536). Keys never render, so they
// are checked here; values may be templates, checked again when they render.
function checkSheetsColumns(node: NodeDef, base: string, issues: IssueList): void {
  // Literal ids and tab names are checked now, so a typo fails publish rather than every run.
  const id = node.params?.['spreadsheet_id'];
  if (typeof id === 'string' && !id.includes('{{') && !SPREADSHEET_ID.test(id.trim()))
    issues.error(
      'invalid_param_type',
      `${base}.params.spreadsheet_id`,
      'spreadsheet_id is not a Google spreadsheet id',
    );
  const sheet = node.params?.['sheet'];
  if (typeof sheet === 'string' && !sheet.includes('{{') && badTabName(sheet))
    issues.error(
      'invalid_param_type',
      `${base}.params.sheet`,
      'sheet is not a tab name Sheets accepts',
    );
  const columns = node.params?.['columns'];
  if (!isJsonObject(columns)) return;
  const keys = Object.keys(columns);
  if (keys.length === 0 || keys.length > SHEETS_COLUMNS_MAX)
    issues.error(
      'invalid_param_type',
      `${base}.params.columns`,
      `columns names 1 to ${String(SHEETS_COLUMNS_MAX)} columns`,
    );
  for (const [key, value] of Object.entries(columns)) {
    if (!SHEETS_COLUMN.test(key))
      issues.error(
        'invalid_param_type',
        `${base}.params.columns.${key}`,
        `${key} is not a column letter, A to ZZ`,
      );
    else if (typeof value === 'object' && value !== null)
      issues.error(
        'invalid_param_type',
        `${base}.params.columns.${key}`,
        'a cell is text, a number, a boolean or a template',
      );
  }
}

function checkEdgeShape(
  node: NodeDef,
  spec: NodeSpec<StepType>,
  base: string,
  issues: IssueList,
): void {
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

// Walks (node, approval state) pairs from entry, so cycles end once every pair is seen. A
// sensitive node with no approval before it, or whose approval an earlier sensitive node already
// used (one approval covers one sensitive step, D-081), gets a warning: the run-time gate refuses it.
type Cover = 'none' | 'fresh' | 'spent';

function checkApprovalPaths(
  def: WorkflowDefinition,
  catalog: Catalog,
  byId: ReadonlyMap<string, number>,
  issues: IssueList,
): void {
  const start = byId.get(def.entry);
  if (start === undefined) return;
  const seen = new Set<string>([`${String(start)}:none`]);
  const queue: { index: number; cover: Cover }[] = [{ index: start, cover: 'none' }];
  const warned = new Set<string>();
  const warnOnce = (code: PublishWarningCode, index: number, message: string): void => {
    const key = `${code}:${String(index)}`;
    if (warned.has(key)) return;
    warned.add(key);
    issues.warn(code, `nodes.${String(index)}`, message);
  };
  for (let i = 0; i < queue.length; i++) {
    const item = queue[i];
    const node = item === undefined ? undefined : def.nodes[item.index];
    if (item === undefined || node === undefined) continue;
    let cover = item.cover;
    if (node.type === 'approval') {
      cover = 'fresh';
    } else if (isNodeType(node.type) && catalog.node(node.type).requiresApproval) {
      if (cover === 'none') {
        warnOnce(
          'approval_path_missing',
          item.index,
          `"${node.id}" can be reached with no approval node before it; the run-time gate will refuse it`,
        );
      } else if (cover === 'spent') {
        warnOnce(
          'approval_already_used',
          item.index,
          `"${node.id}" can be reached after another sensitive step used the same approval; one approval covers one sensitive step, so the run-time gate will refuse it`,
        );
      } else {
        cover = 'spent';
      }
    }
    for (const { target } of edgesOf(node)) {
      const next = byId.get(target);
      const key = `${String(next)}:${cover}`;
      if (next !== undefined && !seen.has(key)) {
        seen.add(key);
        queue.push({ index: next, cover });
      }
    }
  }
}

// timeout_seconds and max_ai_tokens are accepted (the pack's seeds set them), and until a limit
// is enforced publish says so instead of letting a reader assume a bound (REQ-202, D-272).
// RELAY_ENFORCE_LIMITS enforces them (REQ-234), and then says nothing.
function checkLimits(
  def: WorkflowDefinition,
  issues: IssueList,
  enforced: readonly EnforcedLimit[],
): void {
  const { timeout_seconds: timeout, max_ai_tokens: tokens } = def.limits;
  if (timeout !== undefined && !enforced.includes('timeout_seconds')) {
    issues.warn(
      'limit_not_enforced',
      'limits.timeout_seconds',
      'timeout_seconds is recorded but not enforced: a run is not stopped when it passes it',
    );
  }
  if (tokens === undefined) return;
  if (!enforced.includes('max_ai_tokens')) {
    issues.warn(
      'limit_not_enforced',
      'limits.max_ai_tokens',
      'max_ai_tokens is recorded but not enforced: AI steps are not stopped when the run passes it',
    );
  }
  // 0 means the workflow is meant to spend no AI tokens (D-272), so an AI node contradicts it.
  if (tokens === 0) {
    def.nodes.forEach((node, index) => {
      if (node.type === 'ai') {
        issues.warn(
          'ai_token_budget_zero',
          `nodes.${String(index)}`,
          enforced.includes('max_ai_tokens')
            ? `AI node "${node.id}" is in a workflow whose max_ai_tokens is 0, so it fails before calling the model`
            : `AI node "${node.id}" is in a workflow whose max_ai_tokens is 0; once limits are enforced it fails`,
        );
      }
    });
  }
}

// REQ-620, D-360: the usage block is v2 metadata, so it needs its flag; under graded the flag is
// forced off and a v1 definition can't carry it. Examples must fit the schema they illustrate.
function checkUsage(def: WorkflowDefinition, options: ValidateOptions, issues: IssueList): void {
  const usage = def.usage;
  if (usage === undefined) return;
  if (options.workflowUsage !== true) {
    issues.error('invalid_usage', 'usage', 'usage needs RELAY_WORKFLOW_USAGE');
    return;
  }
  if (usage.input_schema === undefined) {
    if (usage.examples !== undefined && usage.examples.length > 0) {
      issues.error(
        'invalid_usage',
        'usage.examples',
        'examples need an input_schema to check them against',
      );
    }
    return;
  }
  const compiled = compileInputSchema(usage.input_schema);
  if (!compiled.ok) {
    issues.error('invalid_input_schema', 'usage.input_schema', compiled.reason);
    return;
  }
  (usage.examples ?? []).forEach((example, index) => {
    // Parse caps an example at 64 levels, so the check can't recurse past the stack.
    if (compiled.validate(example.input)) return;
    const first = compiled.validate.errors?.[0];
    const field = first === undefined ? [] : errorFieldPath(first);
    const where = field.length === 0 ? 'input' : `input.${field.join('.')}`;
    issues.error(
      'invalid_usage',
      `usage.examples.${String(index)}.input`,
      `example "${example.name}" does not match input_schema: ${where} ${first?.message ?? 'is invalid'}`,
    );
  });
}

/** What publish needs of a pinned operation (REQ-494, D-1517). */
export interface PublishOperation {
  readonly method: string;
  readonly paramsCheck: unknown;
  readonly outputCheck: unknown;
}

/** The key `ValidateOptions.operations` is read by. */
export const operationKey = (integration: string, version: number, operation: string): string =>
  JSON.stringify([integration, version, operation]);

export interface PinnedOperationRef {
  readonly integration: string;
  readonly version: number;
  readonly operation: string;
}

/** The operation a call_operation node pins, when its three names are literal. */
export function pinnedOperationOf(node: NodeDef): PinnedOperationRef | null {
  if (node.type !== 'call_operation') return null;
  const integration = node.params?.['integration'];
  const version = node.params?.['version'];
  const operation = node.params?.['operation'];
  if (
    typeof integration !== 'string' ||
    typeof operation !== 'string' ||
    typeof version !== 'number' ||
    !Number.isSafeInteger(version) ||
    version < 1
  )
    return null;
  return { integration, version, operation };
}

/**
 * Structural publish validation (D-005): every problem with its own code, in definition order.
 * Cycles are allowed. A sensitive node with no approval on some path is a warning, not an error.
 */
export interface ValidateOptions {
  /**
   * REQ-494 (D-1517): the operations call_operation nodes pin, read before validation, by
   * `operationKey`; null when the workspace doesn't have one. A node whose key is missing is not
   * checked, so a caller that read nothing (graded, the flag off) changes nothing.
   */
  readonly operations?: ReadonlyMap<string, PublishOperation | null>;
  /**
   * REQ-475 (D-1665): whether each knowledge base a retrieve node names exists in the workspace,
   * read before validation. A name that is missing from the map is not checked, so a caller that
   * read nothing (graded, the flag off, the simulator) changes nothing.
   */
  readonly knowledgeBases?: ReadonlyMap<string, boolean>;
  /** Compiled checks for this call's operations; a new cache per call without it. */
  readonly operationChecks?: CheckLookup;
  /** RELAY_SECRETS: `{"$secret": "NAME"}` is a reference to check (REQ-223), and a webhook may be signed (REQ-224). */
  readonly secrets?: boolean;
  /** RELAY_CONNECTIONS: `{"$connection": "NAME"}` is a reference to check (REQ-460). */
  readonly connections?: boolean;
  /**
   * RELAY_CONNECTIONS: `http_request` may set `query`, `response`, `timeout_ms` and
   * `max_response_bytes` (REQ-465 part two). Off, they stay unknown params, as in v1.
   */
  readonly httpRequestParams?: boolean;
  /** RELAY_TRIGGER_IDEMPOTENCY: a signed webhook may dedupe on `webhook-id` (REQ-224). */
  readonly webhookDedupe?: boolean;
  /** RELAY_WORKFLOW_USAGE: a definition may carry a `usage` block (REQ-620). */
  readonly workflowUsage?: boolean;
  /** RELAY_SCHEDULES: a schedule may set timezone, overlap and catch_up, and its cron must compile (REQ-233). */
  readonly schedules?: boolean;
  /** RELAY_FAILURE_ROUTING: the `on_failure` trigger and field (REQ-238). */
  readonly failureRouting?: boolean;
  /** RELAY_AI_INPUT_GUARD: a definition may carry a `guards` block (REQ-499). */
  readonly aiInputGuard?: boolean;
  /** RELAY_AGENT_NODE: the extension's `agent` node may be published (REQ-286). */
  readonly agentNode?: boolean;
  /** RELAY_MCP_CLIENT: an agent's tool may call a tool on an mcp connection (REQ-470). */
  readonly mcpTools?: boolean;
  /**
   * Each connection an agent's MCP tools name, as the caller read it before publish: null when
   * the workspace has none by that name or it's disabled. Absent skips the check, as the
   * simulator and the builder's offline lint do; the worker still refuses at dispatch. `unread`
   * means the caller couldn't read the draft, so every MCP tool is refused rather than passed.
   */
  readonly mcpConnections?: Readonly<Record<string, McpConnectionView | null>> | 'unread';
  /** RELAY_PRIORITY: a trigger may set `priority` (REQ-265). */
  readonly priority?: boolean;
  /** RELAY_CONCURRENCY_KEYS: a trigger may set `concurrency` (REQ-264). */
  readonly concurrencyKeys?: boolean;
  /** RELAY_THROTTLE_KEYS: a trigger may set `throttle` (REQ-266). */
  readonly throttleKeys?: boolean;
  /** RELAY_PROVIDER_CONNECTIONS: a definition may carry an `ai_routes` block (REQ-416). */
  readonly aiRoutes?: boolean;
  /** RELAY_AI_CACHE: a definition may set `ai_cache` (REQ-422). */
  readonly aiCache?: boolean;
  /** The limits RELAY_ENFORCE_LIMITS enforces, which publish no longer warns about (REQ-234). */
  readonly enforcedLimits?: readonly EnforcedLimit[];
  /** RELAY_EXT_CATALOG: extension node types publish accepts beside the pack's (REQ-207, REQ-497). */
  readonly extension?: ExtensionCatalog | null;
  /**
   * Compiles a `code` node's source the way the sandbox will, returning the problem or null. The
   * engine does no I/O and can't load the sandbox, so the caller supplies it (REQ-497).
   */
  readonly codeSyntax?: (
    source: string,
    language: 'javascript' | 'typescript',
  ) => CodeSourceProblem | null;
}

/** An mcp connection's current version as publish checks it (REQ-470). */
export interface McpConnectionView {
  readonly type: string;
  /** The connection's `tools` allowlist. */
  readonly tools: readonly string[];
}

/**
 * Why a code step's source is refused: it doesn't compile, or the caller couldn't check it (a cap
 * or a failed read), which is never reported as a compile error (D-1221).
 */
export interface CodeSourceProblem {
  readonly kind: 'syntax' | 'unchecked';
  readonly message: string;
}

/** A code step's source cap; a workflow is configuration, not a place to ship a library. */
export const MAX_CODE_SOURCE_BYTES = 64 * 1024;

export type EnforcedLimit = 'timeout_seconds' | 'max_ai_tokens';

export function validateDefinition(
  def: WorkflowDefinition,
  catalog: Catalog,
  options: ValidateOptions = {},
): ValidationResult {
  const issues = new IssueList();
  // Definition order: usage and guards sit before trigger.
  checkUsage(def, options, issues);
  checkGuards(def, options, issues);
  checkTrigger(def, catalog, options, issues);
  checkFailureRouting(def, options, issues);
  if (def.trigger.type !== FAILURE_TRIGGER) {
    checkSigning(def, options, issues);
    checkSchedule(def, options, issues);
    checkPriority(def, options, issues);
    checkConcurrency(def, options, issues);
    checkThrottle(def, options, issues);
  }

  const byId = new Map<string, number>();
  def.nodes.forEach((node, index) => {
    if (!byId.has(node.id)) byId.set(node.id, index);
  });
  if (!byId.has(def.entry)) {
    issues.error('dangling_entry', 'entry', `entry "${def.entry}" is not a node in this workflow`);
  }

  const seenIds = new Set<string>();
  let matchCases = 0;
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

    const found = stepSpec(catalog, options.extension, node.type);
    const spec =
      found !== undefined && options.httpRequestParams === true
        ? withHttpRequestParams(found)
        : found;
    if (spec !== undefined) {
      checkParams(node, spec, base, issues, options);
      if (spec !== found)
        for (const problem of httpRequestParamProblems(node.params ?? {}))
          issues.error('invalid_param_type', `${base}.params.${problem.path}`, problem.message);
      const routing = node.params?.['routing'];
      // checkParams already reported a missing or non-object routing; this checks its insides.
      if (spec.type === 'match_input' && isJsonObject(routing)) {
        const nodeCases = Array.isArray(routing['cases']) ? routing['cases'].length : 0;
        matchCases += nodeCases;
        // A node over its own cap gets the per-node message from checkMatchInputParams instead.
        if (
          nodeCases <= MATCH_INPUT_MAX_CASES &&
          matchCases > MATCH_INPUT_MAX_CASES_PER_DEFINITION
        ) {
          issues.error(
            'invalid_param_type',
            `${base}.params.routing.cases`,
            `a workflow's match_input nodes list at most ${String(MATCH_INPUT_MAX_CASES_PER_DEFINITION)} cases in all`,
          );
        } else {
          for (const problem of checkMatchInputParams(routing)) {
            issues.error(problem.code, `${base}.params.${problem.path}`, problem.message);
          }
        }
      }
      // REQ-626: a credential is only ever a secret reference, so a key never sits in a
      // definition, and with the store off there is nothing it could be. A non-object is
      // checkParams' to report, and a malformed `$secret` object checkSecretRefs'.
      const credential = node.params?.['credential'];
      if (
        spec.type === 'send_email' &&
        isJsonObject(credential) &&
        (options.secrets !== true || !(SECRET_REF_KEY in credential))
      ) {
        issues.error(
          'invalid_secret_ref',
          `${base}.params.credential`,
          options.secrets === true
            ? `credential is a secret reference, {"${SECRET_REF_KEY}": "NAME"}`
            : 'credential is a secret reference, which needs RELAY_SECRETS',
        );
      }
      if (spec.type === 'agent') checkAgent(def, node, base, options, issues);
      if (spec.type === 'send_email')
        for (const problem of sendEmailParamProblems(node.params ?? {}))
          issues.error('invalid_param_type', `${base}.params.${problem.path}`, problem.message);
      checkTemplates(node, spec, base, byId, issues);
      checkEdgeShape(node, spec, base, issues);
      if (options.secrets === true) checkSecretRefs(node, base, issues);
      if (options.connections === true) checkConnectionRefs(node, base, issues);
      if (spec.type === 'call_operation') {
        checkOperationAuth(node, base, options, issues);
        checkPinnedOperation(node, base, options, issues);
      }
      if (isFirstPartyNodeType(spec.type)) checkFirstPartyAuth(node, base, options, issues);
      if (
        spec.type === 'airtable_create_record' ||
        spec.type === 'airtable_update_record' ||
        spec.type === 'airtable_find_records'
      )
        checkAirtableRecord(node, base, issues);
      if (spec.type === 'airtable_find_records') checkAirtableMatch(node, base, issues);
      if (spec.type === 'airtable_update_record') checkAirtableRecordId(node, base, issues);
      if (spec.type === 'notion_create_page') checkNotionPage(node, base, issues);
      if (spec.type === 'notion_query_pages' || spec.type === 'notion_update_page')
        checkNotionQueryUpdate(node, base, issues);
      if (
        spec.type === 'sheets_append_row' ||
        spec.type === 'sheets_find_rows' ||
        spec.type === 'sheets_update_row'
      )
        checkSheetsColumns(node, base, issues);
      if (spec.type === 'sheets_find_rows' || spec.type === 'sheets_update_row')
        checkSheetsFindUpdate(node, base, issues);
      if (spec.type === 'retrieve') checkRetrieve(node, base, options, issues);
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
  checkLimits(def, issues, options.enforcedLimits ?? []);
  checkRedaction(def, issues);
  checkAiRoutes(def, options, issues);
  checkAiCache(def, options, issues);

  const warnings = Object.freeze(issues.warnings);
  const [first, ...rest] = issues.errors;
  return first === undefined
    ? { ok: true, warnings }
    : { ok: false, errors: Object.freeze([first, ...rest] as const), warnings };
}
