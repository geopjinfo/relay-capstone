import { readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { HttpSideEffectClient } from '@relay/clients';
import {
  createApprovalRepository,
  createDb,
  createPool,
  createRepositories,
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
import { FakeAiProvider, type FakeAiMode } from '@relay/engine/testing';
import { buildApi } from '../../../apps/api/src/app.js';
import { loadApiConfig } from '../../../apps/api/src/config.js';
import { createLogger as createApiLogger } from '../../../apps/api/src/observability/logger.js';
import { createApiMetrics } from '../../../apps/api/src/observability/metrics.js';
import { readApiVersion } from '../../../apps/api/src/version.js';
import { wireApi } from '../../../apps/api/src/wiring.js';
import { loadWorkerConfig } from '../../../apps/worker/src/config.js';
import { createLogger as createWorkerLogger } from '../../../apps/worker/src/observability/logger.js';
import { createLeaseService } from '../../../apps/worker/src/services/lease-service.js';
import { createStepService } from '../../../apps/worker/src/services/step-service.js';
import { startWorker, workerRetryPolicy } from '../../../apps/worker/src/worker.js';

// The api and the worker in this process, on one test database and the pack's mock world, for
// the triage corpus (REQ-110). The worker is built from the same pieces as
// apps/worker/src/compose.ts, with two differences on purpose: the model is FakeAiProvider, swapped
// per case through `useModel`, never chosen by AI_PROVIDER (addons.md section 1); and both
// processes log at debug into `logs`, so the leak checks read every line either one wrote. No
// tracing wrapper (off by default in the product too) and no metrics, which nothing here reads.

export const TRIAGE_TOKEN = 'triage-corpus-token-'.padEnd(43, 'q');
export const TRIAGE_AI_KEY = 'triage-corpus-ai-key-'.padEnd(40, 'k');
const WORKER_DRAIN_MS = 2_000;

const readPack = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../pack/data/${name}`, import.meta.url), 'utf8'));

/** Forwards to whichever fake the current case set, so one worker serves every case. */
class SwitchableModel implements AiProvider {
  current: AiProvider = new FakeAiProvider({ mode: 'canned' });
  complete(request: AiRequest, signal: AbortSignal): Promise<AiResponse> {
    return this.current.complete(request, signal);
  }
}

export interface TriageStack {
  readonly url: string;
  /** Every log line the api and the worker wrote, raw. */
  readonly logs: string[];
  useModel(mode: FakeAiMode): FakeAiProvider;
  /** Any provider, for a model the fake's modes can't express. */
  useProvider(provider: AiProvider): void;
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

export async function startTriageStack(opts: {
  readonly databaseUrl: string;
  readonly mockWorldUrl: string;
}): Promise<TriageStack> {
  const logs: string[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _enc, done) {
      logs.push(chunk.toString('utf8'));
      done();
    },
  });
  const cleanups: (() => Promise<unknown>)[] = [];
  try {
    const config = loadApiConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'debug',
      DATABASE_URL: opts.databaseUrl,
      RELAY_DEMO_TOKEN: TRIAGE_TOKEN,
    });
    const apiLog = createApiLogger(config.log, sink);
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
    const app = buildApi(config, {
      ...wireApi({ db, catalog, logger: apiLog, state: { draining: false }, metrics }),
      metrics,
      version: readApiVersion(),
    });
    cleanups.unshift(() => app.close());
    const url = await app.listen({ host: '127.0.0.1', port: 0 });

    const wc = loadWorkerConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'debug',
      DATABASE_URL: opts.databaseUrl,
      WORKER_ID: 'triage-corpus',
      WORKER_POLL_MS: '50',
      WORKER_DRAIN_MS: String(WORKER_DRAIN_MS),
      MOCK_WORLD_URL: opts.mockWorldUrl,
      AI_MODEL: 'alpha-small',
      AI_API_KEY: TRIAGE_AI_KEY,
      // A refund to an unknown order is a 404; keep its retries short so the case ends quickly.
      RETRY_BASE_MS: '20',
      RETRY_CAP_MS: '100',
    });
    const workerLog = createWorkerLogger(wc.log, sink);
    const workerPool = createPool(wc.database, {
      onIdleClientError: (err) => {
        workerLog.warn({ err }, 'idle database client failed');
      },
    });
    cleanups.push(() => workerPool.end());
    const uow = createUnitOfWork(createDb(workerPool), createRepositories, {
      onRollbackError: (err) => {
        workerLog.warn({ err }, 'rollback failed');
      },
      onDeadlockRetry: (err) => {
        workerLog.warn({ err }, 'deadlock, retrying transaction');
      },
    });
    const model = new SwitchableModel();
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
        order_action: orderActionExecutor({ client, mockWorldUrl: wc.mockWorld.baseUrl }),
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
    });
    const leases = createLeaseService(uow, wc.lease, { log: workerLog });
    const worker = startWorker(wc, {
      leases,
      logger: workerLog,
      retry,
      runHandler: steps.runHandler,
    });
    cleanups.splice(1, 0, () => worker.stop());
    return {
      url,
      logs,
      useModel: (mode) => {
        const fake = new FakeAiProvider(mode);
        model.current = fake;
        return fake;
      },
      useProvider: (provider) => {
        model.current = provider;
      },
      stop: () => closeAll(cleanups),
    };
  } catch (err) {
    await closeAll(cleanups).catch(() => undefined);
    throw err;
  }
}
