import { readFileSync } from 'node:fs';
import pg from 'pg';
import { createLocalSecretCipher, HttpSideEffectClient } from '@relay/clients';
import {
  createApprovalRepository,
  createDb,
  createPool,
  createRepositories,
  createSecretReader,
  createUnitOfWork,
  loadSeeds,
} from '@relay/db';
import {
  aiExecutor,
  approvalExecutor,
  conditionExecutor,
  delayExecutor,
  httpRequestExecutor,
  loadCatalog,
  notifyExecutor,
  orderActionExecutor,
  type AiProvider,
  type AiRequest,
  type AiResponse,
} from '@relay/engine';
import { buildApi } from '../../../apps/api/src/app.js';
import { loadApiConfig } from '../../../apps/api/src/config.js';
import { catalogFilesFor } from '../../../apps/api/src/lib/catalog-files.js';
import { createLogger as createApiLogger } from '../../../apps/api/src/observability/logger.js';
import { createApiMetrics } from '../../../apps/api/src/observability/metrics.js';
import { readApiVersion } from '../../../apps/api/src/version.js';
import { wireApi } from '../../../apps/api/src/wiring.js';
import { buildApp as buildTrustdesk } from '../../../apps/trustdesk/src/app.js';
import { createRelayAuthClient } from '../../../apps/trustdesk/src/clients/relay-auth-client.js';
import { createDeskController } from '../../../apps/trustdesk/src/controllers/desk-controller.js';
import { createKbController } from '../../../apps/trustdesk/src/controllers/kb-controller.js';
import { createPolicyController } from '../../../apps/trustdesk/src/controllers/policy-controller.js';
import { createTicketController } from '../../../apps/trustdesk/src/controllers/ticket-controller.js';
import { createToolController } from '../../../apps/trustdesk/src/controllers/tool-controller.js';
import { migrateTrustdesk } from '../../../apps/trustdesk/src/migrate.js';
import { createDeskRepository } from '../../../apps/trustdesk/src/repositories/desk-repository.js';
import { createKbRepository } from '../../../apps/trustdesk/src/repositories/kb-repository.js';
import { createPolicyRepository } from '../../../apps/trustdesk/src/repositories/policy-repository.js';
import { createTicketRepository } from '../../../apps/trustdesk/src/repositories/ticket-repository.js';
import { createToolRepository } from '../../../apps/trustdesk/src/repositories/tool-repository.js';
import { createAuthService } from '../../../apps/trustdesk/src/services/auth-service.js';
import { createDeskService } from '../../../apps/trustdesk/src/services/desk-service.js';
import { createKbService } from '../../../apps/trustdesk/src/services/kb-service.js';
import { createPolicyService } from '../../../apps/trustdesk/src/services/policy-service.js';
import { createTicketService } from '../../../apps/trustdesk/src/services/ticket-service.js';
import { createToolService } from '../../../apps/trustdesk/src/services/tool-service.js';
import { declaredFeatures } from '../../../apps/worker/src/compose.js';
import { loadWorkerConfig } from '../../../apps/worker/src/config.js';
import { createLogger as createWorkerLogger } from '../../../apps/worker/src/observability/logger.js';
import { createLeaseService } from '../../../apps/worker/src/services/lease-service.js';
import { withOrderActionCredential } from '../../../apps/worker/src/services/order-action-credential.js';
import { createSecretResolver } from '../../../apps/worker/src/services/secret-resolver.js';
import { createStepService } from '../../../apps/worker/src/services/step-service.js';
import { startWorker, workerRetryPolicy } from '../../../apps/worker/src/worker.js';

// Relay's api and worker with the secrets store on, and TrustDesk, all in this process on one
// test database, for the TrustDesk triage workflow (REQ-544). The worker's executors, secret
// resolver and declared features are compose.ts's; the model is `TrustdeskModel`, which answers each
// AI step from what the test set, and there is no presence service, metrics or tracing, which
// nothing here reads. TrustDesk checks tokens by asking this Relay, as in compose. TrustDesk is also
// the worker's mock world, so order_action reaches its refund review tool (REQ-545) with the
// worker's ORDER_ACTION_TOKEN, which TrustDesk knows as its tool token.

export const TRUSTDESK_STACK_TOKEN = 'trustdesk-stack-token-'.padEnd(43, 't');
export const TRUSTDESK_TOOL_TOKEN = 'trustdesk-tool-token-'.padEnd(43, 'o');
const KEK = Buffer.alloc(32, 7).toString('base64');
const WORKER_DRAIN_MS = 2_000;

const readPack = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../pack/data/${name}`, import.meta.url), 'utf8'));

/** The workflow's two AI steps, told apart by how their prompts open. */
export type AiStep = 'triage' | 'draft';
const STEP_OF: readonly [string, AiStep][] = [
  ['Triage this support ticket', 'triage'],
  ['Write the reply to this support ticket', 'draft'],
];

/** Answers each AI step with the text the test set for it, and keeps every prompt it saw. */
export class TrustdeskModel implements AiProvider {
  readonly prompts: { readonly step: AiStep; readonly text: string }[] = [];
  private readonly answers = new Map<AiStep, string>();

  answer(step: AiStep, value: unknown): void {
    this.answers.set(step, typeof value === 'string' ? value : JSON.stringify(value));
  }

  reset(): void {
    this.answers.clear();
    this.prompts.length = 0;
  }

  complete(request: AiRequest): Promise<AiResponse> {
    const text = request.messages
      .filter((m) => m.role === 'user')
      .map((m) => m.content)
      .join('\n');
    const step = STEP_OF.find(([opening]) => text.startsWith(opening))?.[1];
    if (step === undefined) throw new Error(`no AI step opens with: ${text.slice(0, 60)}`);
    this.prompts.push({ step, text });
    const answer = this.answers.get(step);
    if (answer === undefined) throw new Error(`the test set no answer for ${step}`);
    return Promise.resolve({
      text: answer,
      usage: { prompt: Math.ceil(text.length / 4), completion: Math.ceil(answer.length / 4) },
      model: request.model,
      finishReason: 'stop',
    });
  }
}

export interface TrustdeskStack {
  readonly relayUrl: string;
  readonly trustdeskUrl: string;
  readonly model: TrustdeskModel;
  /** TrustDesk's own tables, for checking what the workflow left on a ticket. */
  readonly trustdeskPool: pg.Pool;
  stop(): Promise<void>;
}

async function closeAll(steps: readonly (() => Promise<unknown>)[]): Promise<void> {
  let first: Error | undefined;
  for (const step of steps) {
    try {
      await step();
    } catch (err) {
      first ??= err instanceof Error ? err : new Error('stack cleanup failed', { cause: err });
    }
  }
  if (first !== undefined) throw first;
}

export async function startTrustdeskStack(opts: {
  readonly databaseUrl: string;
}): Promise<TrustdeskStack> {
  const cleanups: (() => Promise<unknown>)[] = [];
  try {
    const config = loadApiConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'error',
      DATABASE_URL: opts.databaseUrl,
      RELAY_DEMO_TOKEN: TRUSTDESK_STACK_TOKEN,
      RELAY_PROFILE: 'production',
      // Production turns the demo token off by default (REQ-276); this stack drives the api with it.
      RELAY_DEMO_TOKEN_DISABLED: 'false',
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: KEK,
    });
    if (config.secrets === null) throw new Error('the api config has no secrets store');
    const apiLog = createApiLogger(config.log);
    const apiPool = createPool(config.database, {
      onIdleClientError: (err) => {
        apiLog.warn({ err }, 'idle database client failed');
      },
    });
    cleanups.push(() => apiPool.end());
    const db = createDb(apiPool);
    await loadSeeds(createUnitOfWork(db, createRepositories), {
      catalog: readPack('node_catalog.json'),
      seeds: readPack('seed_workflows.json'),
    });
    const metrics = createApiMetrics({
      pool: () => ({
        total: apiPool.totalCount,
        idle: apiPool.idleCount,
        waiting: apiPool.waitingCount,
      }),
      approvalsPending: () => createApprovalRepository(db).countPending(),
      log: apiLog,
    });
    const catalog = loadCatalog(readPack('node_catalog.json'));
    const api = buildApi(config, {
      ...wireApi({
        db,
        catalog,
        logger: apiLog,
        state: { draining: false },
        metrics,
        flags: { profile: config.profile, flags: [...config.flags] },
        secretCipher: createLocalSecretCipher(config.secrets.current, config.secrets.previous),
        catalogFiles: catalogFilesFor(readPack('node_catalog.json'), false),
      }),
      metrics,
      version: readApiVersion(),
    });
    cleanups.unshift(() => api.close());
    const relayUrl = await api.listen({ host: '127.0.0.1', port: 0 });

    await migrateTrustdesk({ databaseUrl: opts.databaseUrl });
    const trustdeskPool = new pg.Pool({ connectionString: opts.databaseUrl, max: 4 });
    cleanups.push(() => trustdeskPool.end());
    const auth = createAuthService(
      createRelayAuthClient({ baseUrl: relayUrl, timeoutMs: 5_000, onUnavailable: () => {} }),
      { cacheMs: 30_000, maxEntries: 100, now: () => Date.now() },
    );
    const tickets = createTicketRepository(trustdeskPool);
    const trustdesk = buildTrustdesk({
      logger: apiLog.child({ service: 'trustdesk' }),
      version: '0.0.0',
      tickets: createTicketController(auth, createTicketService(tickets)),
      kb: createKbController(auth, createKbService(createKbRepository(trustdeskPool), tickets)),
      policy: createPolicyController(
        auth,
        createPolicyService(tickets, createPolicyRepository(trustdeskPool)),
      ),
      desk: createDeskController(auth, createDeskService(createDeskRepository(trustdeskPool))),
      tools: createToolController(
        TRUSTDESK_TOOL_TOKEN,
        createToolService(createToolRepository(trustdeskPool)),
      ),
    });
    cleanups.unshift(() => trustdesk.close());
    const trustdeskUrl = await trustdesk.listen({ host: '127.0.0.1', port: 0 });

    const wc = loadWorkerConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'error',
      DATABASE_URL: opts.databaseUrl,
      WORKER_ID: 'trustdesk-stack',
      WORKER_POLL_MS: '50',
      WORKER_DRAIN_MS: String(WORKER_DRAIN_MS),
      MOCK_WORLD_URL: trustdeskUrl,
      ORDER_ACTION_TOKEN: TRUSTDESK_TOOL_TOKEN,
      AI_MODEL: 'alpha-small',
      AI_API_KEY: 'trustdesk-stack-ai-key',
      RELAY_PROFILE: 'production',
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: KEK,
      RETRY_BASE_MS: '20',
      RETRY_CAP_MS: '100',
    });
    if (wc.secrets === null) throw new Error('the worker config has no secrets store');
    const workerLog = createWorkerLogger(wc.log);
    const workerPool = createPool(wc.database, {
      onIdleClientError: (err) => {
        workerLog.warn({ err }, 'idle database client failed');
      },
    });
    cleanups.push(() => workerPool.end());
    const workerDb = createDb(workerPool);
    const uow = createUnitOfWork(workerDb, createRepositories);
    const model = new TrustdeskModel();
    const client = new HttpSideEffectClient({
      timeoutMs: wc.mockWorld.timeoutMs,
      maxResponseBytes: wc.mockWorld.maxResponseBytes,
    });
    const retry = workerRetryPolicy(wc);
    const steps = createStepService({
      uow,
      catalog,
      stepCeiling: wc.engine.maxStepsCeiling,
      retry,
      executors: {
        http_request: httpRequestExecutor({ client }),
        notify: notifyExecutor({ client, mockWorldUrl: wc.mockWorld.baseUrl }),
        order_action: orderActionExecutor({
          client: withOrderActionCredential(client, {
            token: wc.mockWorld.orderActionToken,
            baseUrl: wc.mockWorld.baseUrl,
          }),
          mockWorldUrl: wc.mockWorld.baseUrl,
        }),
        condition: conditionExecutor,
        delay: delayExecutor,
        approval: approvalExecutor,
        ai: aiExecutor({
          provider: model,
          model: wc.ai.model,
          maxTokens: wc.ai.maxTokens,
          timeoutMs: wc.ai.timeoutMs,
        }),
      },
      secrets: createSecretResolver({
        uow: createUnitOfWork(workerDb, (ex) => ({ secretReads: createSecretReader(ex) })),
        cipher: createLocalSecretCipher(wc.secrets.current, wc.secrets.previous),
      }),
      enforceLimits: wc.enforceLimits,
    });
    const features = declaredFeatures({ secrets: true, enforceLimits: wc.enforceLimits });
    const leases = createLeaseService(uow, { ...wc.lease, features }, { log: workerLog });
    const worker = startWorker(wc, {
      leases,
      logger: workerLog,
      retry,
      runHandler: steps.runHandler,
    });
    // The worker stops before anything it calls closes.
    cleanups.unshift(() => worker.stop());
    return {
      relayUrl,
      trustdeskUrl,
      model,
      trustdeskPool,
      stop: () => closeAll(cleanups),
    };
  } catch (err) {
    await closeAll(cleanups).catch(() => undefined);
    throw err;
  }
}
