import { agentMcpConnections } from '../executors/agent-params.js';
import { usesHttpRequestParams } from '../executors/http-request-params.js';
import { usesSendEmailRich } from '../executors/send-email-params.js';
import {
  FAILURE_TRIGGER,
  isExtensionNodeType,
  type ExtensionNodeType,
} from '../catalog/catalog.js';
import type { WorkflowDefinition } from '../definition/definition.js';

/**
 * Engine features a run can need from the worker that executes it (REQ-223b, D-313). A run
 * records the ones it needs when it is queued, and a worker claims only runs whose needs are a
 * subset of what it declares. A run that needs nothing is claimable by every worker, so v1 runs
 * and graded runs are unaffected.
 *
 * Add a name here when a new run shape needs worker code an older worker doesn't have. Never
 * rename or remove one: queued runs and live workers still carry it. `enforced_limits` is never
 * required by a run; it exists only for the api's start guard (REQ-234): with
 * RELAY_ENFORCE_LIMITS on, every live worker must enforce, or a run could overspend its budget.
 * `priority_credit` (REQ-265, D-404) is needed by a run whose job carries priority credit, and
 * guards the api's start with RELAY_PRIORITY on: a worker whose claim ignores `jobs.priority_ms`
 * would take a high run's delay or retry early. `failure_routing` guards RELAY_FAILURE_ROUTING
 * and is needed by runs with an `on_failure` field or trigger (REQ-238). `code_step` is needed by a
 * run whose snapshot holds a `code` node and guards RELAY_EXT_CATALOG: only a worker whose
 * extension catalog lists `code` can run one (REQ-497, D-1222). `match_input_step`,
 * `wait_event_step` and `send_email_step` do the same for the other extension nodes (D-1193), so a worker built before a
 * node type existed never claims a run that holds one.
 * `connection_refs` is needed by a run that pinned connections (REQ-460).
 * `ai_input_guard` is needed by a run whose snapshot declares `guards.ai_input` and guards
 * RELAY_AI_INPUT_GUARD: an older worker would run its ai steps unchecked (REQ-499, D-1195).
 * `ai_input_guard_approval` is also needed under `require_approval`: a part-one worker would
 * send a flagged input to the model (D-1197).
 * `http_request_params` is needed by a run whose snapshot has an `http_request` with `query`,
 * `response`, `timeout_ms`, `max_response_bytes` (REQ-465) or `success_statuses` (REQ-572): an
 * older worker would drop them.
 * `send_email_rich` is needed by a run whose snapshot has a `send_email` with `html` or
 * `attachments` (REQ-463, D-1342), for the same reason.
 * `oauth2_connections` is needed by a run that pinned an `oauth2_client_credentials` connection
 * version (REQ-466), and `oauth2_consent` by one that pinned an `oauth2_authorization_code` one
 * (part two): an older worker fails the step as `connection_unusable`.
 * `agent_step` is needed by a run whose snapshot holds an `agent` node and guards
 * RELAY_AGENT_NODE (REQ-286).
 * `mcp_tools` is needed by a run whose snapshot has an `agent` tool on an MCP server and guards
 * RELAY_MCP_CLIENT (REQ-470): an older worker would refuse the call. The insert derives them
 * from the pinned versions' types, since the pin map alone doesn't carry them.
 * `ai_routes` is needed by a run whose snapshot declares `ai_routes` and guards
 * RELAY_PROVIDER_CONNECTIONS: an older worker would call the model it was configured with
 * instead of the node's route (REQ-416, D-1640).
 * `ai_cache` is needed by a run whose snapshot sets `ai_cache` and guards RELAY_AI_CACHE: an older
 * worker can't read the snapshot (REQ-422). A worker declares it only when it calls the gateway.
 * `retry_policies` is never required by a run; like `enforced_limits` it guards the api's start
 * with RELAY_RETRY_POLICIES on, so every live worker reads a run's pinned node retry policy and no
 * run retries by whichever worker happened to claim it (REQ-584).
 * `call_operation_step` is needed by a run with a `call_operation` node (REQ-494). A worker
 * declares it only when it can read imported operations, which RELAY_OPENAPI_IMPORT turns on.
 * `slack_message_step` is needed by a run with a `slack_message` node (REQ-487) and guards
 * RELAY_EXT_CATALOG. Every worker with the extension catalog declares it; a run also pins a
 * connection, so its `connection_refs` keeps it from a worker without connections.
 * `sheets_append_row_step` is the same for a `sheets_append_row` node (REQ-487 part two), and
 * `airtable_record_step` for an `airtable_create_record` node and `notion_page_step` for a
 * `notion_create_page` node (REQ-473); `airtable_find_update_steps` covers both
 * `airtable_find_records` and `airtable_update_record` (REQ-473 part three), and
 * `notion_query_update_steps` both `notion_query_pages` and `notion_update_page` (part four), and
 * `sheets_find_update_steps` both `sheets_find_rows` and `sheets_update_row` (part five).
 * `call_workflow_step` is needed by a run with a `call_workflow` node and guards
 * RELAY_SUBWORKFLOWS (REQ-285).
 * `retrieve_step` is needed by a run with a `retrieve` node (REQ-475) and guards
 * RELAY_KNOWLEDGE_BASE. A worker declares it only when it can embed a query and read the
 * knowledge base tables, which that flag turns on.
 * `secret_bindings` is needed by a run whose trigger bound a tenant's secrets in place of the
 * names its definition uses (REQ-384) and guards RELAY_SECRET_BINDINGS: an older worker would
 * send the workspace's default secret instead of the tenant's.
 * `concurrency_keys` is needed by a run whose job carries a concurrency key and guards
 * RELAY_CONCURRENCY_KEYS (REQ-264): only a worker with the keyed claim keeps a key under its limit.
 * `throttle_keys` is needed by a run whose job carries a throttle and guards RELAY_THROTTLE_KEYS
 * (REQ-266): only a worker that counts starts may admit it.
 */
export const ENGINE_FEATURES = [
  'secret_refs',
  'enforced_limits',
  'priority_credit',
  'failure_routing',
  'failed_run_recovery',
  'code_step',
  'match_input_step',
  'wait_event_step',
  'send_email_step',
  'connection_refs',
  'ai_input_guard',
  'ai_input_guard_approval',
  'http_request_params',
  'send_email_rich',
  'oauth2_connections',
  'oauth2_consent',
  'ai_routes',
  'agent_step',
  'retry_policies',
  'call_operation_step',
  'mcp_tools',
  'slack_message_step',
  'sheets_append_row_step',
  'airtable_record_step',
  'notion_page_step',
  'airtable_find_update_steps',
  'notion_query_update_steps',
  'call_workflow_step',
  'sheets_find_update_steps',
  'retrieve_step',
  'ai_cache',
  'secret_bindings',
  'concurrency_keys',
  'throttle_keys',
] as const;

/** How often a worker refreshes its presence row (REQ-223b). */
export const PRESENCE_INTERVAL_MS = 15_000;

/** A presence row older than this no longer counts as a live worker: four missed refreshes. */
export const PRESENCE_FRESH_SECONDS = 60;

/**
 * The claim protocol a worker speaks, recorded in its presence row. Bump it when the claim
 * changes shape again, so the drain check can tell generations apart. 2: the priority credit
 * (REQ-265).
 */
export const CLAIM_PROTOCOL = 'claim-features/2';

/** Recovery is planned and executed at the same configured step ceiling. */
export const recoveryCeilingFeature = (ceiling: number): string =>
  `failed_run_recovery_ceiling:${String(ceiling)}`;

export type EngineFeature = (typeof ENGINE_FEATURES)[number];

/** The feature a run needs, and a worker declares, for each extension step type (D-1222, D-1193). */
export const EXTENSION_STEP_FEATURES: Readonly<Record<ExtensionNodeType, EngineFeature>> =
  Object.freeze({
    code: 'code_step',
    match_input: 'match_input_step',
    wait_event: 'wait_event_step',
    send_email: 'send_email_step',
    agent: 'agent_step',
    call_operation: 'call_operation_step',
    slack_message: 'slack_message_step',
    sheets_append_row: 'sheets_append_row_step',
    airtable_create_record: 'airtable_record_step',
    notion_create_page: 'notion_page_step',
    airtable_find_records: 'airtable_find_update_steps',
    airtable_update_record: 'airtable_find_update_steps',
    notion_query_pages: 'notion_query_update_steps',
    notion_update_page: 'notion_query_update_steps',
    call_workflow: 'call_workflow_step',
    sheets_find_rows: 'sheets_find_update_steps',
    sheets_update_row: 'sheets_find_update_steps',
    retrieve: 'retrieve_step',
  });

/** The step features for these node types, ignoring pack types; a worker declares these. */
export function extensionStepFeatures(nodeTypes: readonly string[]): EngineFeature[] {
  const features = new Set<EngineFeature>();
  for (const type of nodeTypes) {
    if (isExtensionNodeType(type)) features.add(EXTENSION_STEP_FEATURES[type]);
  }
  return [...features].sort();
}

/** What a run needs, from what the trigger pinned. Sorted, so equal needs compare equal. */
export function requiredFeatures(run: {
  readonly secretPins?: Readonly<Record<string, number>>;
  /** Definition name to the tenant's bound secret (REQ-384); absent or empty means none. */
  readonly secretAliases?: Readonly<Record<string, string>>;
  readonly connectionPins?: Readonly<Record<string, number>>;
  readonly priorityCredit?: boolean;
  /** The run's job carries a concurrency key (REQ-264). */
  readonly concurrencyKey?: boolean;
  /** The run's job carries a throttle (REQ-266). */
  readonly throttleKey?: boolean;
  readonly snapshot?: Pick<
    WorkflowDefinition,
    'on_failure' | 'trigger' | 'guards' | 'ai_routes' | 'ai_cache'
  > & {
    readonly nodes?: readonly {
      readonly type: string;
      readonly params?: Readonly<Record<string, unknown>> | undefined;
    }[];
  };
  readonly triggerType?: string;
  readonly recovery?: boolean;
}): EngineFeature[] {
  const needs: EngineFeature[] = [];
  if (run.recovery === true) needs.push('failed_run_recovery');
  needs.push(...extensionStepFeatures(run.snapshot?.nodes?.map((node) => node.type) ?? []));
  if (run.snapshot?.guards?.ai_input !== undefined) needs.push('ai_input_guard');
  if (run.snapshot?.guards?.ai_input === 'require_approval') needs.push('ai_input_guard_approval');
  if (run.snapshot?.ai_routes !== undefined && Object.keys(run.snapshot.ai_routes).length > 0) {
    needs.push('ai_routes');
  }
  if (run.snapshot?.ai_cache === true) needs.push('ai_cache');
  if (
    run.snapshot?.on_failure !== undefined ||
    run.snapshot?.trigger.type === FAILURE_TRIGGER ||
    run.triggerType === FAILURE_TRIGGER
  ) {
    needs.push('failure_routing');
  }
  if (run.priorityCredit === true) needs.push('priority_credit');
  if (run.concurrencyKey === true) needs.push('concurrency_keys');
  if (run.throttleKey === true) needs.push('throttle_keys');
  if (run.secretPins !== undefined && Object.keys(run.secretPins).length > 0) {
    needs.push('secret_refs');
  }
  if (run.secretAliases !== undefined && Object.keys(run.secretAliases).length > 0) {
    needs.push('secret_bindings');
  }
  if (run.connectionPins !== undefined && Object.keys(run.connectionPins).length > 0) {
    needs.push('connection_refs');
  }
  if (run.snapshot?.nodes?.some(usesHttpRequestParams) === true) needs.push('http_request_params');
  if (
    run.snapshot?.nodes?.some(
      (n) => n.type === 'agent' && agentMcpConnections(n.params ?? {}).length > 0,
    ) === true
  )
    needs.push('mcp_tools');
  if (run.snapshot?.nodes?.some(usesSendEmailRich) === true) needs.push('send_email_rich');
  return needs.sort();
}
