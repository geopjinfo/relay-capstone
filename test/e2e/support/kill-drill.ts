import { Run, TriggerResponse } from '@relay/contract';
import { createTestDatabase, type TestDatabase } from '../../harness/test-db.js';
import { isMsg, spawnWorker, type WorkerProcess } from '../../harness/worker-process.js';
import { startApiStack, STACK_TOKEN, type ApiStack } from './in-process-stack.js';

// The REQ-477 kill -9 drill as a helper for REQ-483's e2e test and manual real-API drill: the api
// in this process on the production profile, workers as real processes, and a worker that kills
// itself with SIGKILL right after its first side-effect call returned.
const PRODUCT_WORKER = '../../apps/worker/src/main.ts';
const CRASH_WORKER = './crash-after-call-worker.ts';
const KEK = Buffer.alloc(32, 7).toString('base64');
const LEASE_MS = 4_000;

const PRODUCTION = {
  RELAY_PROFILE: 'production',
  RELAY_EXT_CATALOG: 'true',
  RELAY_SECRETS: 'true',
  RELAY_SECRETS_KEK: KEK,
  RELAY_CONNECTIONS: 'true',
};

export interface DrillStackOptions {
  /** `host:port` pairs the worker's SSRF guard lets through, for a receiver on loopback. */
  readonly ssrfAllowlist?: string;
}

export interface KillDrillResult {
  readonly runId: string;
  /** How the crashed worker ended; `{ code: null, signal: 'SIGKILL' }` when the drill is sound. */
  readonly crash: { readonly code: number | null; readonly signal: NodeJS.Signals | null };
  /** The resumed run once it ended. */
  readonly run: Run;
}

export interface DrillStack {
  api(method: string, path: string, body?: unknown): Promise<Response>;
  /** Publishes a manual-trigger workflow whose only step is `node`. */
  publishOneStep(id: string, node: Readonly<Record<string, unknown>>): Promise<void>;
  /**
   * Triggers the workflow, lets a worker crash right after the first call landed, then lets a
   * product worker reclaim the run and finish it.
   */
  killAfterFirstCall(
    workflowId: string,
    input?: Readonly<Record<string, unknown>>,
  ): Promise<KillDrillResult>;
  stop(): Promise<void>;
}

async function expectStatus(res: Promise<Response>, status: number): Promise<void> {
  const r = await res;
  if (r.status !== status) {
    throw new Error(`expected ${String(status)}, got ${String(r.status)}: ${await r.text()}`);
  }
}

export async function startDrillStack(options: DrillStackOptions = {}): Promise<DrillStack> {
  const db: TestDatabase = await createTestDatabase();
  let stack: ApiStack | undefined;
  const running: WorkerProcess[] = [];
  try {
    stack = await startApiStack({
      databaseUrl: db.url,
      extensionCatalog: true,
      apiEnv: { ...PRODUCTION, RELAY_DEMO_TOKEN_DISABLED: 'false' },
    });
  } catch (err) {
    await db.drop();
    throw err;
  }
  const live = stack;
  const base = live.url;

  const api = (method: string, path: string, body?: unknown): Promise<Response> =>
    fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${STACK_TOKEN}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const start = (entry: string, id: string, args: readonly string[] = []): WorkerProcess => {
    const w = spawnWorker(
      entry,
      {
        NODE_ENV: 'test',
        LOG_LEVEL: 'info',
        DATABASE_URL: db.url,
        WORKER_ID: id,
        WORKER_LEASE_MS: String(LEASE_MS),
        WORKER_HEARTBEAT_MS: '1000',
        WORKER_POLL_MS: '100',
        AI_MODEL: 'alpha-small',
        AI_API_KEY: 'mock-key',
        ...PRODUCTION,
        RELAY_SSRF_GUARD: 'true',
        ...(options.ssrfAllowlist === undefined
          ? {}
          : { RELAY_SSRF_ALLOWLIST: options.ssrfAllowlist }),
      },
      args,
    );
    running.push(w);
    return w;
  };

  const waitForEnd = async (runId: string, timeoutMs: number): Promise<Run> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const run = Run.parse(await (await api('GET', `/runs/${runId}`)).json());
      if (run.status === 'succeeded' || run.status === 'failed') return run;
      if (Date.now() > deadline) throw new Error(`run ${runId} is still ${run.status}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };

  let drills = 0;
  return {
    api,
    async publishOneStep(id, node) {
      await expectStatus(
        api('POST', '/workflows', {
          id,
          name: id,
          trigger: { type: 'manual' },
          entry: 'act',
          limits: { max_steps: 5 },
          nodes: [{ id: 'act', ...node, next: null }],
        }),
        201,
      );
      await expectStatus(api('POST', `/workflows/${id}/publish`), 200);
    },
    async killAfterFirstCall(workflowId, input = {}) {
      drills += 1;
      const res = await api('POST', `/workflows/${workflowId}/trigger`, { input });
      if (res.status !== 202) throw new Error(`trigger answered ${String(res.status)}`);
      const runId = TriggerResponse.parse(await res.json()).run_id;
      const crashed = start(CRASH_WORKER, `drill-crash-${String(drills)}`, ['1']);
      const landed = await crashed
        .waitFor(isMsg('crashing after call'), 60_000)
        .catch(async (err: unknown) => {
          await crashed.kill();
          throw err;
        });
      const crash = await crashed.ended();
      // A run an earlier failed round left open could be claimed instead; its numbers aren't ours.
      if (landed['key'] !== `${runId}:1`) {
        throw new Error(`the crash worker sent ${String(landed['key'])}, not ${runId}:1`);
      }
      const next = start(PRODUCT_WORKER, `drill-resume-${String(drills)}`);
      try {
        await next.waitFor(isMsg('run claimed', { run_id: runId, reclaimed: true }), 30_000);
        return { runId, crash, run: await waitForEnd(runId, 60_000) };
      } finally {
        await next.kill();
      }
    },
    async stop() {
      try {
        await Promise.all(running.map((w) => w.kill()));
        await live.stop();
      } finally {
        await db.drop();
      }
    },
  };
}
