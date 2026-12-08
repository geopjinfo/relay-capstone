import { flagOn, type FlagName, type ResolvedFlag } from '@relay/contract';
import type { LackingWorker, WorkerPresenceRepository } from '@relay/db';
import { ENGINE_FEATURES, PRESENCE_FRESH_SECONDS, type EngineFeature } from '@relay/engine';

/**
 * The api flag each engine feature guards (REQ-223b, D-313): with it on, every live worker must
 * declare the feature. `secret_refs` is also what new runs need; `enforced_limits` only guards
 * the rollout (REQ-234).
 */
export const FEATURE_FLAGS: Readonly<Record<EngineFeature, FlagName>> = {
  secret_refs: 'RELAY_SECRETS',
  enforced_limits: 'RELAY_ENFORCE_LIMITS',
  priority_credit: 'RELAY_PRIORITY',
  failure_routing: 'RELAY_FAILURE_ROUTING',
  failed_run_recovery: 'RELAY_RECOVERY',
  code_step: 'RELAY_EXT_CATALOG',
  match_input_step: 'RELAY_EXT_CATALOG',
  wait_event_step: 'RELAY_EXT_CATALOG',
  send_email_step: 'RELAY_EXT_CATALOG',
  connection_refs: 'RELAY_CONNECTIONS',
  ai_input_guard: 'RELAY_AI_INPUT_GUARD',
  ai_input_guard_approval: 'RELAY_AI_INPUT_GUARD',
  http_request_params: 'RELAY_CONNECTIONS',
  send_email_rich: 'RELAY_EXT_CATALOG',
  oauth2_connections: 'RELAY_CONNECTIONS',
  oauth2_consent: 'RELAY_CONNECTIONS',
  ai_routes: 'RELAY_PROVIDER_CONNECTIONS',
  agent_step: 'RELAY_AGENT_NODE',
  retry_policies: 'RELAY_RETRY_POLICIES',
  call_operation_step: 'RELAY_OPENAPI_IMPORT',
  mcp_tools: 'RELAY_MCP_CLIENT',
  slack_message_step: 'RELAY_EXT_CATALOG',
  sheets_append_row_step: 'RELAY_EXT_CATALOG',
  airtable_record_step: 'RELAY_EXT_CATALOG',
  notion_page_step: 'RELAY_EXT_CATALOG',
  airtable_find_update_steps: 'RELAY_EXT_CATALOG',
  notion_query_update_steps: 'RELAY_EXT_CATALOG',
  call_workflow_step: 'RELAY_SUBWORKFLOWS',
  concurrency_keys: 'RELAY_CONCURRENCY_KEYS',
  throttle_keys: 'RELAY_THROTTLE_KEYS',
  sheets_find_update_steps: 'RELAY_EXT_CATALOG',
  retrieve_step: 'RELAY_KNOWLEDGE_BASE',
  ai_cache: 'RELAY_AI_CACHE',
  secret_bindings: 'RELAY_SECRET_BINDINGS',
};

/**
 * A second flag a feature's step also needs before any run can hold it. retrieve is an extension
 * type, so with RELAY_EXT_CATALOG off no workflow can use it and an uploads-only deploy of
 * RELAY_KNOWLEDGE_BASE needs nothing from the workers (REQ-475).
 */
const FEATURE_ALSO_NEEDS: Partial<Record<EngineFeature, FlagName>> = {
  retrieve_step: 'RELAY_EXT_CATALOG',
};

export interface FeatureRefusal {
  readonly feature: EngineFeature;
  readonly flag: FlagName;
  readonly workers: readonly LackingWorker[];
}

/**
 * Step two of a rolling deploy (REQ-223b): before the api turns on a flag whose runs need an
 * engine feature, every live worker must declare it. Otherwise the run would wait for a worker
 * that can claim it, or, from a worker older than the guard, be claimed and fail. Returns one
 * refusal per feature that some live worker lacks; empty means the api may start.
 */
export async function featureRefusals(
  flags: readonly ResolvedFlag[],
  presence: Pick<WorkerPresenceRepository, 'lacking'>,
): Promise<FeatureRefusal[]> {
  const refusals: FeatureRefusal[] = [];
  for (const feature of ENGINE_FEATURES) {
    const flag = FEATURE_FLAGS[feature];
    if (!flagOn(flags, flag)) continue;
    const also = FEATURE_ALSO_NEEDS[feature];
    if (also !== undefined && !flagOn(flags, also)) continue;
    const workers = await presence.lacking(feature, PRESENCE_FRESH_SECONDS);
    if (workers.length > 0) refusals.push({ feature, flag, workers });
  }
  return refusals;
}

/** One line per refusal, naming the workers, for the startup error. */
export function describeRefusals(refusals: readonly FeatureRefusal[]): string {
  return refusals
    .map((r) => {
      const names = r.workers
        .map(
          (w) =>
            `${w.owner} (${w.workerVersion ?? 'no fresh presence row: older worker or not announcing'})`,
        )
        .join(', ');
      return `${r.flag} needs every live worker to run ${r.feature}; these don't: ${names}. Drain or upgrade them, turn the feature on for them, then start the api again.`;
    })
    .join('\n');
}
