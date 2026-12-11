// The worker's object graph (CODING_STANDARDS 1.3), shared by main.ts and the test-only drill
// entrypoints, so a drill runs the product worker and differs only in what it wraps.
import { readFileSync } from 'node:fs';
import {
  createLocalSecretCipher,
  createOrgEgressDispatcher,
  createSsrfGuardedAgent,
  callListedMcpTool,
  exchange,
  fetchClientCredentialsToken,
  oauthErrorOf,
  refreshAccessToken,
  HttpSideEffectClient,
  OpenAiCompatibleProvider,
  loadRecordedProvider,
  openRecordingFile,
  recordingAiProvider,
  RecordingsError,
  signedHeaders,
  signingKey,
  signApprovalLink,
  embedderFor,
  ResendTransport,
  SmtpTransport,
  createErrorReporter,
  type ErrorReporter,
} from '@relay/clients';
import { EVAL_SUITE_LIMITS, flagOn } from '@relay/contract';
import {
  createDb,
  createPool,
  createRepositories,
  createConnectionReader,
  createOperationReader,
  createKnowledgeReader,
  createConnectionGrantRepository,
  createConnectionTokenRepository,
  createAiRunKeyRepository,
  createOperatorAiKeyGrants,
  createOperatorUsageRepository,
  type ClaimFilter,
  type DueByOrg,
  type JobRepository,
  type QueueDepth,
  type OperatorUsage,
  createSecretReader,
  createUnitOfWork,
  createApprovalRepository,
  createWebhookSendRepository,
  createEvalWorkRepository,
  createEmailOutboxRepository,
  ensureAuditPartitions,
  sealAuditEvents,
  createWorkerPresenceRepository,
  createPostgresJobWake,
  TOKEN_LEASE_SECONDS,
} from '@relay/db';
import { startAuditSealer } from './runner/audit-sealer.js';
import { startJobWake } from './runner/job-wake.js';
import { ORG_DUE_SAMPLE_MS, startOrgDueSampler } from './runner/org-due-sampler.js';
import { startWebhookLoop, type WebhookLoop } from './runner/webhook-loop.js';
import {
  ACCOUNT_EMAIL_BATCH,
  ACCOUNT_EMAIL_RETENTION_SECONDS,
  createAccountEmailSender,
} from './services/account-email-sender.js';
import { createAiKeyPolicy, withOrgRoutes, type AiKeyPolicy } from './services/ai-key-policy.js';
import { createEvalRunner, type EvalRunnerDeps } from './services/eval-runner.js';
import {
  createWebhookSender,
  type ApprovalLinks,
  type WebhookEmail,
  WEBHOOK_BATCH,
  WEBHOOK_LEASE_SECONDS,
  WEBHOOK_TIMEOUT_MS,
} from './services/webhook-sender.js';
import {
  agentExecutor,
  agentToolExecutor,
  aiExecutor,
  callOperationExecutor,
  slackMessageExecutor,
  sheetsAppendRowExecutor,
  airtableCreateRecordExecutor,
  notionCreatePageExecutor,
  airtableFindRecordsExecutor,
  airtableUpdateRecordExecutor,
  notionQueryPagesExecutor,
  notionUpdatePageExecutor,
  sheetsFindRowsExecutor,
  sheetsUpdateRowExecutor,
  codeExecutor,
  createMatchInputExecutor,
  approvalExecutor,
  conditionExecutor,
  delayExecutor,
  httpRequestExecutor,
  loadCatalogs,
  SEND_EMAIL_ATTACHMENT_BYTES_MAX,
  sendEmailExecutor,
  notifyExecutor,
  orderActionExecutor,
  PRESENCE_INTERVAL_MS,
  extensionStepFeatures,
  recoveryCeilingFeature,
  UpstreamError,
  waitEventExecutor,
  callWorkflowExecutor,
  nextFireAfter,
  type AiProvider,
  type NodeSpec,
  type StepType,
  type EmailTransport,
  type OperationSource,
  type Embedder,
  type KnowledgeSource,
  retrieveExecutor,
  type McpCaller,
  type SideEffectClient,
} from '@relay/engine';
import { ConfigError, type WorkerConfig } from './config.js';
import { createLogger, type Logger } from './observability/logger.js';
import { createWorkerMetrics, type WorkerMetrics } from './observability/metrics.js';
import { traceDbQuery, tracedAiProvider } from './observability/tracing.js';
import type { ShutdownTarget } from './runner/shutdown.js';
import {
  BOT_CONNECTOR_SCOPE,
  createTeamsBotTokens,
  teamsTokenUrl,
} from './services/teams-bot-token.js';
import { createLeaseService } from './services/lease-service.js';
import { createPresenceService } from './services/presence-service.js';
import { withOrderActionCredential } from './services/order-action-credential.js';
import {
  createOAuth2Tokens,
  type FetchToken,
  type RefreshToken,
} from './services/oauth2-tokens.js';
import {
  createConnectionResolver,
  type ConnectionResolver,
} from './services/connection-resolver.js';
import { createSecretResolver, type SecretResolver } from './services/secret-resolver.js';
import { createRunKeyResolver, type RunKeyResolver } from './services/run-key-resolver.js';
import { sandboxCodeRunner } from '@relay/code-sandbox';
import { createStepService, type ExecutorRegistry } from './services/step-service.js';
import type { AiBudgetHolds } from './services/budget-hold.js';
import { startWorker, workerRetryPolicy } from './worker.js';
import {
  acrossWorkspaces,
  ALL_WORKSPACES,
  evalRunKeysOf,
  leaseOrg,
  workerScope,
} from './tenancy/worker-scope.js';

// Same depth from src/ and dist/, so both resolve to the repo's pack (SAD 6, catalog row).
const CATALOG_URL = new URL('../../../pack/data/node_catalog.json', import.meta.url);

/**
 * Multi mode on a worker whose model key is real (direct or prism): a step the key policy puts
 * on the operator's key is held to the org plan's AI spend limit (REQ-752). Null in single mode,
 * and for a mock or recorded provider, which spend no key.
 */
export function planAiSpendFor(config: {
  readonly tenancy: WorkerConfig['tenancy'];
  readonly ai: Pick<WorkerConfig['ai'], 'provider' | 'model' | 'maxTokens' | 'timeoutMs'>;
}): AiBudgetHolds | null {
  if (config.tenancy !== 'multi') return null;
  if (config.ai.provider !== 'direct' && config.ai.provider !== 'prism') return null;
  return { model: config.ai.model, maxTokens: config.ai.maxTokens, timeoutMs: config.ai.timeoutMs };
}

/**
 * REQ-780: the reads that leave out suspended orgs' work in multi mode, the queue counts (D-2269)
 * and the eval claim (D-2268), as the claims pass it over. Single mode passes no filter argument
 * at all, so it sends the statements it sent before suspension.
 */
export function suspendedOrgReads(tenancy: WorkerConfig['tenancy']): SuspendedOrgReads {
  const filter: [] | [ClaimFilter] = tenancy === 'multi' ? [{ skipSuspendedOrgs: true }] : [];
  return {
    depth: (jobs) => jobs.depthByState(...filter),
    dueOrLeased: (jobs) => jobs.countDueOrLeased(...filter),
    dueByOrg: (jobs, topN) => jobs.dueByOrg(topN, ...filter),
    evalRunner: tenancy === 'multi' ? { skipSuspendedOrgs: true } : {},
  };
}

export interface SuspendedOrgReads {
  depth(jobs: Pick<JobRepository, 'depthByState'>): Promise<QueueDepth>;
  dueOrLeased(jobs: Pick<JobRepository, 'countDueOrLeased'>): Promise<number>;
  dueByOrg(jobs: Pick<JobRepository, 'dueByOrg'>, topN: number): Promise<DueByOrg>;
  /** Spread into the eval runner's deps. */
  readonly evalRunner: Pick<EvalRunnerDeps, 'skipSuspendedOrgs'>;
}

/**
 * mock, direct and prism all speak the OpenAI chat API; only the base URL and key differ.
 * `recorded` replays a recordings file read once at start, and a direct worker with
 * AI_RECORD_TO appends each answer to that file (REQ-551). A file that can't be read or written
 * stops the worker here, naming its variable.
 */
export function aiProviderFor(config: WorkerConfig, logger: Logger): AiProvider {
  const ai = config.ai;
  if (ai.provider === 'recorded') {
    const file = ai.recordingsFile;
    if (file === null)
      throw new ConfigError(['AI_RECORDINGS_FILE'], 'AI_RECORDINGS_FILE: is required');
    try {
      return loadRecordedProvider(file);
    } catch (err) {
      const why = err instanceof RecordingsError ? err.message : 'cannot be read';
      throw new ConfigError(['AI_RECORDINGS_FILE'], `AI_RECORDINGS_FILE: ${why}`, { cause: err });
    }
  }
  const live = new OpenAiCompatibleProvider({
    baseUrl: ai.baseUrl,
    apiKey: ai.apiKey,
    maxResponseBytes: ai.maxResponseBytes,
    structuredOutput: ai.structuredOutput,
    stepHeaders: ai.stepHeaders,
    ...(ai.routing === null ? {} : { routing: ai.routing }),
    ...(ai.reasoningEffort === null ? {} : { reasoningEffort: ai.reasoningEffort }),
    ...(ai.seed === null ? {} : { seed: ai.seed }),
  });
  const recordTo = ai.recordTo;
  if (recordTo === null) return live;
  let append: (line: string) => Promise<void>;
  try {
    append = openRecordingFile(recordTo);
  } catch (err) {
    throw new ConfigError(['AI_RECORD_TO'], 'AI_RECORD_TO: cannot be written', { cause: err });
  }
  return recordingAiProvider(live, append, (err, key) => {
    logger.error(
      { err, recording_key: key },
      'recording an AI answer failed; the answer was still used, record this prompt again',
    );
  });
}

export interface ComposeOptions {
  /** Test drills wrap the side-effect client; the product passes nothing (SAD 13). */
  readonly wrapClient?: (client: SideEffectClient) => SideEffectClient;
  /** Test drills wrap the AI provider the same way, to crash around a model call (REQ-570). */
  readonly wrapAi?: (provider: AiProvider) => AiProvider;
}

export interface ComposedWorker {
  readonly logger: Logger;
  /** Sentry (REQ-474); main.ts flushes it last at shutdown. Null when off. */
  readonly errors: ErrorReporter | null;
  /** What onShutdownSignals drains and closes. */
  readonly shutdown: ShutdownTarget;
  /** main.ts serves its registry on the metrics listener. */
  readonly metrics: WorkerMetrics;
}

/**
 * The SSRF guard's dispatcher under the flag; null keeps undici's default, as v1 and graded have
 * it. With an org egress exception (REQ-719), the leased run's org picks the agent per call.
 */
export function guardedDispatcher(
  config: Pick<WorkerConfig, 'ssrf'> & Partial<Pick<WorkerConfig, 'orgEgress'>>,
): ReturnType<typeof createOrgEgressDispatcher> | null {
  if (!config.ssrf.enabled) return null;
  const guard = { allow: config.ssrf.allow, deny: config.ssrf.deny };
  const exception = config.orgEgress ?? null;
  return exception === null
    ? createSsrfGuardedAgent(guard)
    : createOrgEgressDispatcher({ guard, exception, orgOf: leaseOrg });
}

/**
 * The client send_email fetches attachments with (REQ-463): the same SSRF guard and timeout as
 * every workflow-driven call. UPSTREAM_MAX_RESPONSE_BYTES only lowers per call, so it gets the
 * attachment budget as its own cap (D-1342).
 */
export function attachmentHttpClient(
  config: Pick<WorkerConfig, 'mockWorld'>,
  guard: ReturnType<typeof guardedDispatcher>,
): HttpSideEffectClient {
  return new HttpSideEffectClient({
    timeoutMs: config.mockWorld.timeoutMs,
    maxResponseBytes: SEND_EMAIL_ATTACHMENT_BYTES_MAX,
    ...(guard === null ? {} : { dispatcher: guard }),
  });
}

/**
 * The token call (REQ-466): through the SSRF guard like every workflow call, with HTTP_TIMEOUT_MS
 * held under the refresh lease, so a slow token endpoint never outlives the lease and lets a
 * second worker call too. A consent's refresh (part two) goes the same way.
 */
export function oauth2Refresher(
  timeoutMs: number,
  guard: ReturnType<typeof guardedDispatcher>,
): RefreshToken {
  const capped = Math.min(timeoutMs, (TOKEN_LEASE_SECONDS - 5) * 1_000);
  return async (settings, clientSecret, refreshToken, signal) => {
    try {
      const token = await refreshAccessToken(settings, clientSecret, refreshToken, {
        timeoutMs: capped,
        signal,
        dispatcher: guard ?? undefined,
      });
      return { kind: 'issued', token };
    } catch (err) {
      // RFC 6749 5.2: the refresh token is revoked or expired, so only a new consent helps. Only
      // a 400 says so; the same word on a 5xx is a provider fault, and revoking would be too much.
      if (
        err instanceof UpstreamError &&
        err.status === 400 &&
        oauthErrorOf(err) === 'invalid_grant'
      )
        return { kind: 'invalid_grant' };
      throw err;
    }
  };
}

/** The client-credentials token call, on the same guard and capped timeout. */
export function oauth2TokenFetcher(
  timeoutMs: number,
  guard: ReturnType<typeof guardedDispatcher>,
): FetchToken {
  const capped = Math.min(timeoutMs, (TOKEN_LEASE_SECONDS - 5) * 1_000);
  return (settings, clientSecret, signal) =>
    fetchClientCredentialsToken(settings, clientSecret, {
      timeoutMs: capped,
      signal,
      dispatcher: guard ?? undefined,
    });
}

/**
 * The agent's MCP tool calls (REQ-470): through the SSRF guard like every workflow call, with
 * HTTP_TIMEOUT_MS for the whole exchange and UPSTREAM_MAX_RESPONSE_BYTES per answer. The step's
 * key rides in `_meta` so a server that dedupes can.
 */
export function mcpCallerFor(
  config: Pick<WorkerConfig, 'mockWorld'>,
  guard: ReturnType<typeof guardedDispatcher>,
): McpCaller {
  return (req, signal) =>
    callListedMcpTool(
      { url: req.url, authorization: req.authorization },
      req.tool,
      req.arguments,
      {
        timeoutMs: config.mockWorld.timeoutMs,
        maxResponseBytes: config.mockWorld.maxResponseBytes,
        signal,
        dispatcher: guard ?? undefined,
      },
      req.idempotencyKey === null ? {} : { 'relay/idempotency_key': req.idempotencyKey },
    );
}

/**
 * What a worker declares (REQ-223b, D-313): a feature only when its code is configured, so a
 * worker with the store off never claims a run that pinned secrets, and the api's start guard
 * sees which workers enforce limits (REQ-234). Every worker's claim honours the priority credit,
 * so `priority_credit` is always declared (REQ-265). Every worker can read failure routing
 * snapshots, so it also declares `failure_routing` (REQ-238), and every worker's ai executor
 * applies the input guard, so it declares `ai_input_guard` (REQ-499).
 */
export function declaredFeatures(on: {
  readonly secrets: boolean;
  readonly connections?: boolean;
  /** A worker that calls the gateway can send an ai step to its route (REQ-416). */
  readonly aiRoutes?: boolean;
  /** A worker that calls the gateway can ask its exact-match cache (REQ-422). */
  readonly aiCache?: boolean;
  /** RELAY_MCP_CLIENT: this worker sends agent MCP tool calls (REQ-470). */
  readonly mcp?: boolean;
  readonly enforceLimits: boolean;
  /** RELAY_RETRY_POLICIES: the worker reads each run's pinned node retry policy (REQ-584). */
  readonly retryPolicies?: boolean;
  /** RELAY_CONCURRENCY_KEYS: this worker claims with the keyed claim (REQ-264). */
  readonly concurrencyKeys?: boolean;
  /** RELAY_THROTTLE_KEYS: this worker's keyed claim counts throttled starts (REQ-266). */
  readonly throttleKeys?: boolean;
  readonly recoveryStepCeiling?: number;
  /** The node types this worker's extension catalog lists; each adds its step feature (D-1222, D-1193). */
  readonly extensionNodeTypes?: readonly string[];
}): string[] {
  return [
    // Every worker with the store from REQ-384 on sends a tenant's bound secret.
    ...(on.secrets ? (['secret_refs', 'secret_bindings'] as const) : []),
    // The connection resolver gets oauth2 tokens from REQ-466 on, and consent grants from part two.
    ...(on.connections === true
      ? (['connection_refs', 'oauth2_connections', 'oauth2_consent'] as const)
      : []),
    ...(on.connections === true && on.mcp === true ? (['mcp_tools'] as const) : []),
    ...(on.enforceLimits ? (['enforced_limits'] as const) : []),
    ...(on.aiRoutes === true ? (['ai_routes'] as const) : []),
    ...(on.aiCache === true ? (['ai_cache'] as const) : []),
    ...(on.retryPolicies === true ? (['retry_policies'] as const) : []),
    // Only the keyed claim honours a key's limit, so only a worker using it may take keyed runs.
    ...(on.concurrencyKeys === true ? (['concurrency_keys'] as const) : []),
    // The keyed claim admits a throttled job only when counting is on, so it needs both.
    ...(on.concurrencyKeys === true && on.throttleKeys === true
      ? (['throttle_keys'] as const)
      : []),
    'priority_credit',
    'failure_routing',
    'ai_input_guard',
    'ai_input_guard_approval',
    // Every worker from REQ-465 on reads http_request's query, response and caps.
    'http_request_params',
    ...(on.recoveryStepCeiling === undefined
      ? []
      : ['failed_run_recovery', recoveryCeilingFeature(on.recoveryStepCeiling)]),
    ...extensionStepFeatures(on.extensionNodeTypes ?? []),
    // Every worker that runs send_email from REQ-463 on sends its html and attachments.
    ...(on.extensionNodeTypes?.includes('send_email') === true ? ['send_email_rich'] : []),
  ];
}

/**
 * With RELAY_KNOWLEDGE_BASE on, why the worker can't run retrieve steps, or null when it can
 * (REQ-475). It runs before compose, so a worker that would refuse never announces retrieve_step
 * or claims a run. A failed check names its error, never a missing table it didn't see.
 */
export async function knowledgeTablesProblem(
  config: Pick<WorkerConfig, 'database'>,
): Promise<string | null> {
  const pool = createPool({ ...config.database, max: 1 }, { onIdleClientError: () => undefined });
  try {
    return (await createKnowledgeReader(createDb(pool)).available())
      ? null
      : 'RELAY_KNOWLEDGE_BASE is on but the knowledge base tables are missing: the server needs pgvector 0.8 or later and migration 0105 (RUNBOOK, Knowledge bases)';
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return `RELAY_KNOWLEDGE_BASE is on but the knowledge base tables could not be checked: ${detail}`;
  } finally {
    await pool.end();
  }
}

/**
 * The extension types this worker can run, so it registers and declares only those: call_operation
 * needs the operation reader, which RELAY_OPENAPI_IMPORT builds (REQ-494), and retrieve the
 * knowledge reader and an embedder, which RELAY_KNOWLEDGE_BASE builds (REQ-475).
 */
export function runnableExtensionTypes(
  types: readonly string[],
  can: { readonly operations: boolean; readonly knowledge?: boolean },
): string[] {
  return types.filter(
    (type) =>
      (type !== 'call_operation' || can.operations) &&
      (type !== 'retrieve' || can.knowledge === true),
  );
}

// Shared with the test stacks so they run this wiring; only order_action gets the token (REQ-545).
export function workerExecutors(
  config: Pick<WorkerConfig, 'mockWorld' | 'ai' | 'email'>,
  deps: {
    readonly client: SideEffectClient;
    /**
     * Fetches send_email attachments: the same guard and timeout as `client`, with the 10 MiB
     * attachment budget as its cap (REQ-463). Without it a step with attachments fails with
     * email_unavailable, never with a smaller cap than the budget it reports.
     */
    readonly attachmentClient?: SideEffectClient;
    readonly provider: AiProvider;
    /** The extension catalog's node types; empty under graded. */
    readonly extensionNodeTypes?: readonly string[];
    /** Reads pinned imported operations (REQ-494); call_operation is registered only with it. */
    readonly operations?: OperationSource;
    /** Sends agent MCP tool calls; present only with RELAY_MCP_CLIENT on (REQ-470). */
    readonly mcp?: McpCaller;
    /** Knowledge bases and the query embedder (REQ-475); retrieve is registered only with them. */
    readonly knowledge?: {
      readonly source: KnowledgeSource;
      readonly embedder: Embedder;
      /** Multi mode with a real embeddings key: the org plan's grant and the booking (REQ-754). */
      readonly operatorKey?: Parameters<typeof retrieveExecutor>[0]['operatorKey'];
    };
  },
): ExecutorRegistry {
  const { client } = deps;
  const ai = {
    provider: deps.provider,
    model: config.ai.model,
    maxTokens: config.ai.maxTokens,
    timeoutMs: config.ai.timeoutMs,
    ...(config.ai.nodeModels === null ? {} : { allowedModels: config.ai.nodeModels.allowed }),
  };
  return {
    http_request: httpRequestExecutor({ client }),
    notify: notifyExecutor({
      client,
      mockWorldUrl: config.mockWorld.baseUrl,
      ...(config.mockWorld.notifyEmailUrl === null
        ? {}
        : { emailUrl: config.mockWorld.notifyEmailUrl }),
    }),
    order_action: orderActionExecutor({
      client: withOrderActionCredential(client, {
        token: config.mockWorld.orderActionToken,
        baseUrl: config.mockWorld.baseUrl,
      }),
      mockWorldUrl: config.mockWorld.baseUrl,
    }),
    condition: conditionExecutor,
    delay: delayExecutor,
    approval: approvalExecutor,
    ai: aiExecutor(ai),
    // Registered only when the extension catalog lists it, so graded never has a code executor.
    ...(deps.extensionNodeTypes?.includes('code') === true
      ? { code: codeExecutor({ runner: sandboxCodeRunner }) }
      : {}),
    ...(deps.extensionNodeTypes?.includes('match_input') === true
      ? { match_input: createMatchInputExecutor() }
      : {}),
    ...(deps.extensionNodeTypes?.includes('wait_event') === true
      ? { wait_event: waitEventExecutor }
      : {}),
    // REQ-285: it only parks; the api's router starts the child, so the worker needs no flag.
    ...(deps.extensionNodeTypes?.includes('call_workflow') === true
      ? { call_workflow: callWorkflowExecutor }
      : {}),
    // REQ-286: tool calls go out through the same client as http_request, guard and timeout included.
    ...(deps.extensionNodeTypes?.includes('agent') === true
      ? {
          agent: agentExecutor(ai),
          agent_tool: agentToolExecutor(httpRequestExecutor({ client }), deps.mcp),
        }
      : {}),
    // REQ-626: the transport is operator config; the client keeps its timeout and SSRF guard.
    ...(deps.extensionNodeTypes?.includes('send_email') === true
      ? {
          send_email: sendEmailExecutor({
            transport: emailTransport(config, client),
            from: config.email.from,
            allowedDomains: config.email.allowedDomains,
            ...(deps.attachmentClient === undefined
              ? {}
              : { attachmentClient: deps.attachmentClient }),
          }),
        }
      : {}),
    ...(deps.extensionNodeTypes?.includes('call_operation') === true &&
    deps.operations !== undefined
      ? { call_operation: callOperationExecutor({ client, operations: deps.operations }) }
      : {}),
    // REQ-475: the embedder is operator config, like the AI provider, not a workflow-set URL.
    ...(deps.extensionNodeTypes?.includes('retrieve') === true && deps.knowledge !== undefined
      ? {
          retrieve: retrieveExecutor({
            knowledge: deps.knowledge.source,
            embedder: deps.knowledge.embedder,
            ...(deps.knowledge.operatorKey === undefined
              ? {}
              : { operatorKey: deps.knowledge.operatorKey }),
          }),
        }
      : {}),
    // REQ-487: the same guarded client as http_request; the resolver opens the bot token. A run
    // with a connection pin needs connection_refs, so a worker without connections never claims one.
    ...(deps.extensionNodeTypes?.includes('slack_message') === true
      ? { slack_message: slackMessageExecutor({ client }) }
      : {}),
    ...(deps.extensionNodeTypes?.includes('sheets_append_row') === true
      ? { sheets_append_row: sheetsAppendRowExecutor({ client }) }
      : {}),
    ...(deps.extensionNodeTypes?.includes('airtable_create_record') === true
      ? { airtable_create_record: airtableCreateRecordExecutor({ client }) }
      : {}),
    ...(deps.extensionNodeTypes?.includes('notion_create_page') === true
      ? { notion_create_page: notionCreatePageExecutor({ client }) }
      : {}),
    ...(deps.extensionNodeTypes?.includes('airtable_find_records') === true
      ? { airtable_find_records: airtableFindRecordsExecutor({ client }) }
      : {}),
    ...(deps.extensionNodeTypes?.includes('airtable_update_record') === true
      ? { airtable_update_record: airtableUpdateRecordExecutor({ client }) }
      : {}),
    ...(deps.extensionNodeTypes?.includes('notion_query_pages') === true
      ? { notion_query_pages: notionQueryPagesExecutor({ client }) }
      : {}),
    ...(deps.extensionNodeTypes?.includes('notion_update_page') === true
      ? { notion_update_page: notionUpdatePageExecutor({ client }) }
      : {}),
    ...(deps.extensionNodeTypes?.includes('sheets_find_rows') === true
      ? { sheets_find_rows: sheetsFindRowsExecutor({ client }) }
      : {}),
    ...(deps.extensionNodeTypes?.includes('sheets_update_row') === true
      ? { sheets_update_row: sheetsUpdateRowExecutor({ client }) }
      : {}),
  };
}

export function composeWorker(config: WorkerConfig, opts: ComposeOptions = {}): ComposedWorker {
  const errors =
    config.errors === null
      ? null
      : createErrorReporter({ ...config.errors, service: 'relay-worker' });
  const logger = createLogger(config.log, undefined, errors);
  const pool = createPool(config.database, {
    onIdleClientError: (err) => {
      logger.warn({ err }, 'idle database client failed');
    },
  });
  const hooks = {
    onRollbackError: (err: unknown) => {
      logger.warn({ err }, 'rollback failed');
    },
    onDeadlockRetry: (err: unknown) => {
      logger.warn({ err }, 'deadlock, retrying transaction');
    },
  };
  // A db client span per statement under a claim span (REQ-274); no wrapper with tracing off.
  const db = createDb(pool, config.otel.enabled ? { observe: traceDbQuery } : {});
  // REQ-714 part two: every job-path transaction sets `relay.workspace_id` to the leased run's
  // workspace, or to ALL_WORKSPACES for a claim, and throws when it has neither.
  const scoped = { ...hooks, workspaceId: workerScope };
  const uow = createUnitOfWork(db, createRepositories, scoped);
  // REQ-223: with the store on, a step's `{"$secret": ...}` references open at step time.
  const secrets: SecretResolver | null =
    config.secrets === null
      ? null
      : createSecretResolver({
          uow: createUnitOfWork(db, (ex) => ({ secretReads: createSecretReader(ex) }), scoped),
          cipher: createLocalSecretCipher(
            config.secrets.current,
            config.secrets.previous,
            config.secrets.orgs,
          ),
        });
  // REQ-416: a routed ai step's run key is sealed under the same workspace key as secrets.
  // Only a worker that calls the gateway gets the run key, so it can never go to another provider.
  const runKeys: RunKeyResolver | null =
    config.secrets === null || config.ai.provider !== 'prism'
      ? null
      : createRunKeyResolver({
          uow: createUnitOfWork(
            db,
            (ex) => ({
              secretReads: createSecretReader(ex),
              runKeyReads: (workspaceId: string) => createAiRunKeyRepository(ex, { workspaceId }),
            }),
            scoped,
          ),
          cipher: createLocalSecretCipher(
            config.secrets.current,
            config.secrets.previous,
            config.secrets.orgs,
          ),
        });

  const aiKeys = aiKeyPolicyFor(config, db, hooks);
  if (config.ai.orgRoutes.length > 0)
    // REQ-719 part three: which orgs' model steps leave AI_BASE_URL, and for which host.
    logger.info(
      {
        ai_org_routes: config.ai.orgRoutes.map((r) => ({
          org_id: r.orgId,
          host: new URL(r.baseUrl).host,
        })),
      },
      'per-org model routing',
    );

  const orgDueTopN = config.fairShareMetrics?.orgDueTopN ?? 0;
  const fairShareMetrics = { queueWait: config.fairShareMetrics !== null, orgDue: orgDueTopN > 0 };
  // REQ-780 (D-2269): in multi mode the counts leave out the work the claims pass over, so the
  // scaler doesn't keep workers for it.
  const suspendedReads = suspendedOrgReads(config.tenancy);
  const metrics = createWorkerMetrics(
    {
      // The queue gauges count every workspace's jobs.
      queueDepth: async () =>
        (
          await acrossWorkspaces(() =>
            uow.transaction(async (repos) => ({
              ok: true,
              depth: await suspendedReads.depth(repos.jobs),
            })),
          )
        ).depth,
      jobsDueOrLeased: async () =>
        (
          await acrossWorkspaces(() =>
            uow.transaction(async (repos) => ({
              ok: true,
              count: await suspendedReads.dueOrLeased(repos.jobs),
            })),
          )
        ).count,
      pool: () => ({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }),
      log: logger,
    },
    fairShareMetrics,
  );

  // The pack catalog always; the extension one beside it only with RELAY_EXT_CATALOG (REQ-207).
  const catalogs = loadCatalogs(JSON.parse(readFileSync(CATALOG_URL, 'utf8')), {
    extension: flagOn(config.flags, 'RELAY_EXT_CATALOG'),
  });
  const catalog = catalogs.pack;
  logger.info({ extension_catalog: catalogs.extension?.nodeTypes ?? null }, 'node catalogs loaded');
  // REQ-494: call_operation runs only where imported operations can be read; elsewhere the worker
  // neither registers it nor declares its feature, so it never claims such a run.
  const operations = flagOn(config.flags, 'RELAY_OPENAPI_IMPORT')
    ? createOperationReader(db, workerScope)
    : null;
  // REQ-475: retrieve runs only where a query can be embedded and the bases read.
  const knowledge =
    config.embeddings === null
      ? null
      : {
          source: createKnowledgeReader(db, workerScope),
          embedder: embedderFor(config.embeddings),
          ...retrieveOperatorKeyFor(config, db, hooks),
        };
  const extensionNodeTypes = runnableExtensionTypes(catalogs.extension?.nodeTypes ?? [], {
    operations: operations !== null,
    knowledge: knowledge !== null,
  });
  const retry = workerRetryPolicy(config);
  // REQ-268: with the guard on, every workflow-driven call goes through one checking dispatcher.
  // The AI provider keeps its own: its base URL is operator config, not something a workflow sets.
  const guard = guardedDispatcher(config);
  logger.info(
    {
      ssrf_guard: guard !== null,
      ssrf_allow: guard === null ? null : config.ssrf.allow,
      ssrf_deny: guard === null ? null : config.ssrf.deny,
      // REQ-719: the one org whose runs may reach its listed host:port pairs; null for none.
      ssrf_org_egress: guard === null ? null : config.orgEgress,
    },
    'outbound http',
  );
  const http = new HttpSideEffectClient({
    timeoutMs: config.mockWorld.timeoutMs,
    maxResponseBytes: config.mockWorld.maxResponseBytes,
    ...(guard === null ? {} : { dispatcher: guard }),
  });
  const client = opts.wrapClient ? opts.wrapClient(http) : http;
  const attachmentHttp = attachmentHttpClient(config, guard);
  const attachmentClient = opts.wrapClient ? opts.wrapClient(attachmentHttp) : attachmentHttp;
  // ai.complete spans; a no-op tracer when OTEL_ENABLED is off (SAD 12).
  const traced = tracedAiProvider(aiProviderFor(config, logger), {
    provider: config.ai.provider,
    baseUrl: config.ai.baseUrl,
    captureContent: config.otel.captureAiContent,
  });
  const provider = opts.wrapAi ? opts.wrapAi(traced) : traced;
  // REQ-470: the config refuses RELAY_MCP_CLIENT without RELAY_CONNECTIONS, and the resolver
  // below is what fills each call's url and token, so both gate the caller.
  const mcpOn =
    flagOn(config.flags, 'RELAY_MCP_CLIENT') &&
    config.secrets !== null &&
    flagOn(config.flags, 'RELAY_CONNECTIONS');
  const executors = workerExecutors(config, {
    ...(mcpOn ? { mcp: mcpCallerFor(config, guard) } : {}),
    client,
    attachmentClient,
    provider,
    extensionNodeTypes,
    ...(operations === null ? {} : { operations }),
    ...(knowledge === null ? {} : { knowledge }),
  });

  // REQ-460: with connections on (which the config ties to the store), `{"$connection": ...}`
  // header values open at step time.
  const connections: ConnectionResolver | null =
    config.secrets === null || !flagOn(config.flags, 'RELAY_CONNECTIONS')
      ? null
      : createConnectionResolver({
          uow: createUnitOfWork(
            db,
            (ex) => ({
              secretReads: createSecretReader(ex),
              connectionReads: createConnectionReader(ex),
            }),
            scoped,
          ),
          cipher: createLocalSecretCipher(
            config.secrets.current,
            config.secrets.previous,
            config.secrets.orgs,
          ),
          // REQ-466: client-credentials tokens, fetched through the same guard and timeout.
          tokens: createOAuth2Tokens({
            uow: createUnitOfWork(
              db,
              (ex) => ({ connectionTokens: createConnectionTokenRepository(ex) }),
              scoped,
            ),
            cipher: createLocalSecretCipher(
              config.secrets.current,
              config.secrets.previous,
              config.secrets.orgs,
            ),
            fetchToken: oauth2TokenFetcher(config.mockWorld.timeoutMs, guard),
            grants: {
              uow: createUnitOfWork(
                db,
                (ex) => ({ connectionGrants: createConnectionGrantRepository(ex) }),
                scoped,
              ),
              refresh: oauth2Refresher(config.mockWorld.timeoutMs, guard),
            },
            owner: config.lease.owner,
            log: logger,
          }),
          ...(operations === null ? {} : { operations }),
        });

  const planAiSpend = planAiSpendFor(config);
  const steps = createStepService({
    uow,
    catalog,
    extension: catalogs.extension,
    executors,
    stepCeiling: config.engine.maxStepsCeiling,
    retry,
    metrics,
    ...(secrets === null ? {} : { secrets }),
    ...(connections === null ? {} : { connections }),
    ...(runKeys === null ? {} : { runKeys }),
    ...(aiKeys === null ? {} : { aiKeys }),
    enforceLimits: config.enforceLimits,
    costLedger: config.costLedger,
    retryPolicies: config.retryPolicies,
    ...(config.aiBudgets
      ? {
          aiBudgets: {
            model: config.ai.model,
            maxTokens: config.ai.maxTokens,
            timeoutMs: config.ai.timeoutMs,
          },
        }
      : {}),
    ...(config.ai.nodeModels === null ? {} : { nodeModels: config.ai.nodeModels }),
    ...(planAiSpend === null ? {} : { planAiSpend }),
  });
  const features = declaredFeatures({
    ...(config.profile === 'production'
      ? { recoveryStepCeiling: config.engine.maxStepsCeiling }
      : {}),
    secrets: secrets !== null,
    connections: connections !== null,
    // Only a worker holding the run key resolver (gateway provider, secrets on) claims routed runs.
    aiRoutes: runKeys !== null,
    // Only a worker that calls the gateway sends the cache header, so only it claims such runs.
    aiCache: config.ai.stepHeaders,
    mcp: mcpOn,
    enforceLimits: config.enforceLimits,
    retryPolicies: config.retryPolicies,
    concurrencyKeys: config.concurrencyKeys,
    throttleKeys: config.throttleKeys,
    extensionNodeTypes,
  });
  const leases = createLeaseService(
    uow,
    {
      ...config.lease,
      features,
      ...(config.concurrencyKeys ? { concurrencyKeys: true } : {}),
      ...(config.fairClaim === null ? {} : { fairClaim: config.fairClaim }),
      ...(config.tenancy === 'multi' ? { skipSuspendedOrgs: true } : {}),
    },
    { log: logger, metrics },
  );
  // Production only, so a graded worker writes nothing new (the graded claim is unchanged: its
  // runs need no feature).
  const presence =
    config.profile === 'production'
      ? createPresenceService(
          createWorkerPresenceRepository(db),
          { owner: config.lease.owner, features, intervalMs: PRESENCE_INTERVAL_MS },
          logger,
        )
      : null;
  void presence?.start();
  const worker = startWorker(config, {
    leases,
    logger,
    retry,
    runHandler: steps.runHandler,
    metrics,
  });
  // REQ-236: on its own connection, outside the pool, so it never holds a pooled client.
  const listenOn = config.notifyWake;
  const wake =
    listenOn === null
      ? null
      : startJobWake(createPostgresJobWake(listenOn), {
          wake: () => {
            worker.wake();
          },
          logger,
          metrics,
        });
  // REQ-237: outbound webhooks, through the same SSRF guard as workflow calls.
  // REQ-463: email channels send through the same transport send_email steps use.
  const webhooks = startWebhooks(config, db, hooks, guard, logger, metrics, {
    transport: emailTransport(config, client),
    from: config.email.from,
    credential: config.email.channelCredential,
    allowedDomains: config.email.allowedDomains,
    // SMTP's whole-send deadline is three waits; both stay inside the 60 s delivery lease.
    timeoutMs: Math.min(
      config.email.transport === 'smtp' ? config.email.smtp.timeoutMs * 3 : WEBHOOK_TIMEOUT_MS,
      (WEBHOOK_LEASE_SECONDS - 10) * 1_000,
    ),
  });
  // REQ-728: account email (verify, reset, invite) goes through the same transport and sender.
  const accountEmail = startAccountEmail(config, db, logger, emailTransport(config, client));
  // REQ-283: eval runs share the provider, so a suite scores what a workflow's ai step would get.
  // Routed eval runs take the same run key a routed ai step does (REQ-500 part three).
  // Eval runs aren't leases, so their run-key reads take the eval run's workspace by name.
  const evalRunKeys = runKeys === null ? null : evalRunKeysOf(runKeys);
  const evals = startEvalRuns(config, db, provider, catalog.node('ai'), logger, evalRunKeys, {
    policy: aiKeys,
    hooks,
  });
  const sealer = startAuditSealer(config.runner.auditSealMs, {
    seal: () => sealAuditEvents(db),
    ensurePartitions: () => ensureAuditPartitions(db),
    log: logger.child({ component: 'audit-sealer' }),
  });
  // REQ-745: multi only; one worker's read at a time (a try lock held for the read alone),
  // and dashboards take max by org_id.
  const orgDue =
    orgDueTopN > 0
      ? startOrgDueSampler(ORG_DUE_SAMPLE_MS, {
          read: async () =>
            (
              await uow.transaction(async (repos) => ({
                ok: true,
                due: (await repos.jobs.tryLockOrgDueRead())
                  ? await suspendedReads.dueByOrg(repos.jobs, orgDueTopN)
                  : null,
              }))
            ).due,
          publish: (due) => {
            metrics.orgDue(due);
          },
          log: logger.child({ component: 'org-due-sampler' }),
        })
      : null;
  return {
    logger,
    errors,
    metrics,
    shutdown: {
      stop: async () => {
        try {
          await Promise.all([
            worker.stop(),
            sealer.stop(),
            orgDue?.stop(),
            wake?.stop(),
            webhooks?.stop(),
            accountEmail?.stop(),
            evals?.stop(),
          ]);
        } finally {
          await presence?.stop();
        }
      },
      close: async () => {
        await pool.end();
        await guard?.close();
      },
    },
  };
}

/** Finished deliveries are kept this long for the delivery log, then deleted (REQ-237). */
export const WEBHOOK_RETENTION_SECONDS = 30 * 24 * 3_600;

/** How long an emailed approval link stays usable (REQ-464); the verifier caps it at 7 days. */
const APPROVAL_LINK_TTL_SECONDS = 72 * 3_600;

function approvalLinksFor(
  links: { readonly secret: string; readonly publicUrl: string },
  db: ReturnType<typeof createDb>,
  hooks: Parameters<typeof createUnitOfWork>[2],
): ApprovalLinks {
  return {
    publicUrl: links.publicUrl,
    ttlSeconds: APPROVAL_LINK_TTL_SECONDS,
    sign: (claims) => signApprovalLink(links.secret, claims),
    async pendingGate(workspaceId, runId, nodeId) {
      const uow = createUnitOfWork(
        db,
        (ex) => ({ approvals: createApprovalRepository(ex, { workspaceId }) }),
        { ...hooks, workspaceId },
      );
      const { value } = await uow.transaction(async ({ approvals }) => ({
        ok: true,
        value: await approvals.pendingGateAt(runId, nodeId),
      }));
      return value;
    },
  };
}

/** The outbound webhook sender, with RELAY_WEBHOOKS on (which the config ties to RELAY_SECRETS). */
function startWebhooks(
  config: WorkerConfig,
  db: ReturnType<typeof createDb>,
  hooks: Parameters<typeof createUnitOfWork>[2],
  guard: ReturnType<typeof guardedDispatcher>,
  logger: Logger,
  metrics: WorkerMetrics,
  email: WebhookEmail,
): WebhookLoop | null {
  if (!flagOn(config.flags, 'RELAY_WEBHOOKS') || config.secrets === null) return null;
  // Shutdown aborts sends in flight, so the drain fits the container's grace period; an aborted
  // delivery is given back with no attempt counted and goes out after the restart.
  const abort = new AbortController();
  const teams = config.teams;
  const sender = createWebhookSender({
    slackApprovals: flagOn(config.flags, 'RELAY_SLACK_APPROVALS'),
    ...(config.approvalLinks === null
      ? {}
      : { approvalLinks: approvalLinksFor(config.approvalLinks, db, hooks) }),
    ...(teams === null
      ? {}
      : {
          teams: {
            tokens: createTeamsBotTokens({
              timeoutMs: WEBHOOK_TIMEOUT_MS,
              fetchToken: (signal) =>
                fetchClientCredentialsToken(
                  {
                    token_url: teamsTokenUrl(teams.tenantId),
                    client_id: teams.appId,
                    scope: BOT_CONNECTOR_SCOPE,
                    client_auth: 'body',
                  },
                  teams.appPassword,
                  { timeoutMs: WEBHOOK_TIMEOUT_MS, signal, dispatcher: guard ?? undefined },
                ),
            }),
            shutdown: abort.signal,
          },
        }),
    uow: createUnitOfWork(
      db,
      (ex) => ({
        webhookSends: createWebhookSendRepository(ex),
        secretReads: createSecretReader(ex),
      }),
      // The sender drains every workspace's deliveries, like the claim.
      { ...hooks, workspaceId: ALL_WORKSPACES },
    ),
    cipher: createLocalSecretCipher(
      config.secrets.current,
      config.secrets.previous,
      config.secrets.orgs,
    ),
    post: async (req) => {
      const res = await exchange(
        { method: 'POST', url: req.url, headers: req.headers, rawJson: req.body },
        {
          timeoutMs: WEBHOOK_TIMEOUT_MS,
          // The receiver's answer is only read to free the connection.
          maxResponseBytes: 65_536,
          signal: abort.signal,
          dispatcher: guard ?? undefined,
        },
      );
      return { status: res.status };
    },
    signing: { signingKey, signedHeaders },
    email: { ...email, shutdown: abort.signal },
    owner: config.lease.owner,
    log: logger.child({ component: 'webhook-sender' }),
    metrics,
    stopping: () => abort.signal.aborted,
  });
  const loop = startWebhookLoop({
    pass: () => sender.pass(),
    purge: () => sender.purge(WEBHOOK_RETENTION_SECONDS, 5_000),
    batch: WEBHOOK_BATCH,
    pollMs: 1_000,
    purgeEveryMs: 60_000,
    log: logger.child({ component: 'webhook-sender' }),
  });
  return {
    stop: async () => {
      abort.abort();
      await loop.stop();
    },
  };
}

/** The account email outbox drain (REQ-728); only with a transport and a sender configured. */
function startAccountEmail(
  config: WorkerConfig,
  db: ReturnType<typeof createDb>,
  logger: Logger,
  transport: EmailTransport | null,
): WebhookLoop | null {
  if (transport === null || config.email.from === null) return null;
  const abort = new AbortController();
  const log = logger.child({ component: 'account-email' });
  const sender = createAccountEmailSender({
    outbox: createEmailOutboxRepository(db),
    transport,
    from: config.email.from,
    credential: config.email.channelCredential,
    // SMTP's whole-send deadline is three waits; both stay inside the 60 s lease.
    timeoutMs: Math.min(
      config.email.transport === 'smtp' ? config.email.smtp.timeoutMs * 3 : WEBHOOK_TIMEOUT_MS,
      50_000,
    ),
    owner: config.lease.owner,
    log,
    shutdown: abort.signal,
  });
  const loop = startWebhookLoop({
    pass: () => sender.pass(),
    purge: () => sender.purge(ACCOUNT_EMAIL_RETENTION_SECONDS, 5_000),
    batch: ACCOUNT_EMAIL_BATCH,
    pollMs: 2_000,
    purgeEveryMs: 300_000,
    label: 'account email',
    log,
  });
  return {
    stop: async () => {
      abort.abort();
      await loop.stop();
    },
  };
}

/** An eval run's lease; the heartbeat extends it every third of that while a case is out. */
export const EVAL_LEASE_SECONDS = 60;
/** Due eval schedules one fire pass takes; a full pass is followed by another at once. */
export const EVAL_FIRES_PER_PASS = 10;
/** How often a worker looks for due eval schedules. */
export const EVAL_SCHEDULE_POLL_MS = 5_000;

/**
 * REQ-754: in multi mode a worker with a real key (direct or prism) runs a tenant's unrouted model
 * step on it only when the org's plan grants it; else on AI_TENANT_MOCK_URL when set, else the step
 * is refused. A mock or recorded worker spends no key, and single mode builds nothing here.
 * REQ-719 part three: RELAY_ORG_AI_BASE_URL puts a listed org's unrouted model steps on that org's
 * own endpoint first, whatever the worker's provider.
 */
export function aiKeyPolicyFor(
  config: WorkerConfig,
  db: ReturnType<typeof createDb>,
  hooks: Parameters<typeof createUnitOfWork>[2] = {},
): AiKeyPolicy | null {
  if (config.tenancy !== 'multi') return null;
  const keyed = operatorKeyPolicy(config, db, hooks);
  if (config.ai.orgRoutes.length === 0) return keyed;
  return withOrgRoutes({
    routes: new Map(
      config.ai.orgRoutes.map((r) => [r.orgId, keylessProvider(config, r.baseUrl)] as const),
    ),
    orgOf: leaseOrg,
    next: keyed,
  });
}

function operatorKeyPolicy(
  config: WorkerConfig,
  db: ReturnType<typeof createDb>,
  hooks: Parameters<typeof createUnitOfWork>[2],
): AiKeyPolicy | null {
  if (config.ai.provider !== 'direct' && config.ai.provider !== 'prism') return null;
  const reads = createUnitOfWork(db, (ex) => ({ grants: createOperatorAiKeyGrants(ex) }), hooks);
  const mockUrl = config.ai.tenantMockUrl;
  return createAiKeyPolicy({
    grants: {
      granted: async (workspaceId) =>
        (
          await reads.transaction(async ({ grants }) => ({
            ok: true,
            granted: await grants.granted(workspaceId),
          }))
        ).granted,
    },
    mock: mockUrl === null ? null : keylessProvider(config, mockUrl),
  });
}

/** A model endpoint the operator's key is never sent to: the tenant mock or an org's route. */
function keylessProvider(config: WorkerConfig, baseUrl: string): AiProvider {
  return tracedAiProvider(
    new OpenAiCompatibleProvider({
      baseUrl,
      // Neither checks a key; the operator's is never sent to them.
      apiKey: 'tenant-mock',
      maxResponseBytes: config.ai.maxResponseBytes,
      // As the main mock path sends them, so a tenant's step asks the same way.
      structuredOutput: config.ai.structuredOutput,
      stepHeaders: config.ai.stepHeaders,
    }),
    { provider: 'mock', baseUrl, captureContent: config.otel.captureAiContent },
  );
}

/**
 * REQ-754 part two: in multi mode a retrieve step embeds its query on the operator's embeddings
 * key only when the org's plan grants it, and books the tokens. The mock embedder spends nothing.
 */
export function retrieveOperatorKeyFor(
  config: Pick<WorkerConfig, 'tenancy' | 'embeddings'>,
  db: ReturnType<typeof createDb>,
  hooks: Parameters<typeof createUnitOfWork>[2] = {},
): { operatorKey?: NonNullable<Parameters<typeof retrieveExecutor>[0]['operatorKey']> } {
  if (config.tenancy !== 'multi' || config.embeddings?.EMBEDDINGS_PROVIDER !== 'openai') return {};
  const reads = createUnitOfWork(db, (ex) => ({ grants: createOperatorAiKeyGrants(ex) }), hooks);
  const book = operatorUsageBooker(db, hooks);
  return {
    operatorKey: {
      granted: async (workspaceId) =>
        (
          await reads.transaction(async ({ grants }) => ({
            ok: true,
            granted: await grants.granted(workspaceId),
          }))
        ).granted,
      book: (workspaceId, u) =>
        book(workspaceId, {
          origin: 'embedding',
          ref: u.knowledgeBase,
          model: u.model,
          promptTokens: u.promptTokens,
          completionTokens: 0,
        }),
    },
  };
}

/** Books a multi-mode call on the operator's key outside a run step (REQ-754 part two). */
export function operatorUsageBooker(
  db: ReturnType<typeof createDb>,
  hooks: Parameters<typeof createUnitOfWork>[2] = {},
): (workspaceId: string, usage: OperatorUsage) => Promise<void> {
  return async (workspaceId, usage) => {
    const uow = createUnitOfWork(
      db,
      (ex) => ({ books: createOperatorUsageRepository(ex, { workspaceId }) }),
      // The row's workspace names the transaction, so the worker's RLS rule (0178) lets it in.
      { ...hooks, workspaceId },
    );
    await uow.transaction(async ({ books }) => {
      await books.book(usage);
      return { ok: true };
    });
  };
}

/** The eval runner (REQ-283 part two), with RELAY_EVAL_SUITES on. One run at a time per worker. */
function startEvalRuns(
  config: WorkerConfig,
  db: ReturnType<typeof createDb>,
  provider: AiProvider,
  spec: NodeSpec<StepType>,
  logger: Logger,
  runKeys: RunKeyResolver | null,
  aiKeys: { policy: AiKeyPolicy | null; hooks: Parameters<typeof createUnitOfWork>[2] },
): WebhookLoop | null {
  if (!flagOn(config.flags, 'RELAY_EVAL_SUITES')) return null;
  const abort = new AbortController();
  const log = logger.child({ component: 'eval-runner' });
  const runner = createEvalRunner({
    repo: createEvalWorkRepository(db, ALL_WORKSPACES),
    provider,
    ai: {
      model: config.ai.model,
      maxTokens: config.ai.maxTokens,
      timeoutMs: config.ai.timeoutMs,
      allowed: config.ai.nodeModels?.allowed ?? null,
    },
    spec,
    owner: config.lease.owner,
    leaseSeconds: EVAL_LEASE_SECONDS,
    heartbeatMs: (EVAL_LEASE_SECONDS * 1_000) / 3,
    shutdown: abort.signal,
    log,
    schedules: {
      max: EVAL_FIRES_PER_PASS,
      activeLimit: EVAL_SUITE_LIMITS.activeRuns,
      nextAfter: nextFireAfter,
    },
    ...(runKeys === null ? {} : { runKeys }),
    ...(aiKeys.policy === null
      ? {}
      : { operatorKey: { policy: aiKeys.policy, book: operatorUsageBooker(db, aiKeys.hooks) } }),
    // REQ-780: as the job claims, a suspended org's eval runs wait in multi mode (D-2268).
    ...suspendedOrgReads(config.tenancy).evalRunner,
  });
  const loop = startWebhookLoop({
    pass: () => runner.pass(),
    batch: 1,
    pollMs: 2_000,
    purgeEveryMs: Number.POSITIVE_INFINITY,
    log,
    label: 'eval run',
  });
  // Schedules fire on their own loop, so an occurrence isn't late while this worker works a run.
  const fires = startWebhookLoop({
    pass: () => runner.fireSchedules(),
    batch: EVAL_FIRES_PER_PASS,
    pollMs: EVAL_SCHEDULE_POLL_MS,
    purgeEveryMs: Number.POSITIVE_INFINITY,
    log,
    label: 'eval schedule',
  });
  return {
    stop: async () => {
      abort.abort();
      await Promise.all([loop.stop(), fires.stop()]);
    },
  };
}

/** RELAY_EMAIL_TRANSPORT as an EmailTransport (REQ-626, REQ-627); null for none. */
function emailTransport(
  config: Pick<WorkerConfig, 'email'>,
  client: SideEffectClient,
): EmailTransport | null {
  switch (config.email.transport) {
    case 'resend':
      return new ResendTransport({ client, baseUrl: config.email.resendUrl });
    case 'smtp':
      if (config.email.smtp.url === null) throw new Error('RELAY_SMTP_URL is required for smtp');
      return new SmtpTransport({
        url: config.email.smtp.url,
        requireTls: config.email.smtp.requireTls,
        timeoutMs: config.email.smtp.timeoutMs,
      });
    case 'none':
      return null;
  }
}
