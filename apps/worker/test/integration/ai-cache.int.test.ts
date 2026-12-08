import { pino } from 'pino';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import {
  aiExecutor,
  loadCatalog,
  retryPolicy,
  validateDefinition,
  type AiProvider,
  type AiRequest,
  type AiResponse,
  type WorkflowDefinition,
} from '@relay/engine';
import { newRunId } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import type { RunHandlerContext } from '../../src/services/run-handler.js';
import { createLeaseService } from '../../src/services/lease-service.js';
import { createStepService } from '../../src/services/step-service.js';

const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const log = pino({ level: 'silent' });
const schema = {
  type: 'object',
  properties: { category: { type: 'string', enum: ['refund', 'question'] } },
  required: ['category'],
  additionalProperties: false,
};

let db: TestDatabase;
let pool: { end(): Promise<void> };
let uow: UnitOfWork<Repositories>;
let seq = 0;

/** Fails the first answer's schema once, so the step makes its repair call too. */
class Gateway implements AiProvider {
  readonly requests: AiRequest[] = [];
  private readonly replies = ['not json', '{"category":"refund"}'];
  complete(req: AiRequest): Promise<AiResponse> {
    this.requests.push(req);
    return Promise.resolve({
      text: this.replies.shift() ?? '{"category":"refund"}',
      usage: { prompt: 3, completion: 2 },
      model: 'alpha-small',
      finishReason: 'stop',
    });
  }
}

const ctx = (): RunHandlerContext => ({
  signal: new AbortController().signal,
  log,
  exclusive: (fn) => fn(),
});

function cachedWorkflow(): WorkflowDefinition {
  seq += 1;
  const def: WorkflowDefinition = {
    id: `wf_cached_${String(seq)}`,
    name: 'Cached',
    trigger: { type: 'manual' },
    entry: 'triage',
    limits: { max_steps: 5 },
    ai_cache: true,
    nodes: [
      {
        id: 'triage',
        type: 'ai',
        params: { prompt: 'Sort it', output_schema: schema },
        next: null,
      },
    ],
  };
  const checked = validateDefinition(def, catalog, { aiCache: true });
  if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
  return def;
}

async function trigger(def: WorkflowDefinition): Promise<string> {
  const runId = newRunId();
  await uow.transaction(async (r) => {
    await r.workflows.create(def);
    await r.workflows.publish(def.id, def);
    const created = await r.runs.createQueued({
      runId,
      workflowId: def.id,
      snapshot: def,
      workflowVersion: 1,
      triggerType: 'manual',
      input: {},
      traceId: 'a'.repeat(32),
      traceParent: null,
    });
    if (created.kind !== 'created') throw new Error(created.kind);
    await r.jobs.enqueue(runId);
    return { ok: true };
  });
  return runId;
}

const leasesWith = (features: readonly string[]) =>
  createLeaseService(
    uow,
    { owner: 'w1', leaseMs: 30_000, heartbeatMs: 5_000, maxReclaims: 10, features: [...features] },
    { log },
  );

beforeAll(async () => {
  db = await createTestDatabase();
  const p = createPool(
    {
      connectionString: db.url,
      max: 4,
      applicationName: 'relay-worker:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  pool = p;
  uow = createUnitOfWork(createDb(p), createRepositories);
});
beforeEach(async () => {
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

describe('exact-match cache opt-in in the worker (REQ-422 part one)', () => {
  it('REQ-422: a worker without the ai_cache feature never claims the run; one with it asks the cache on the first call only, scoped to the workspace', async () => {
    const runId = await trigger(cachedWorkflow());
    expect(await leasesWith([]).claim()).toBeNull();
    const lease = await leasesWith(['ai_cache']).claim();
    expect(lease?.runId).toBe(runId);
    if (lease === null) return;
    const gateway = new Gateway();
    await createStepService({
      uow,
      catalog,
      stepCeiling: 1_000,
      retry: retryPolicy({ httpMaxRetries: 2, retryBaseMs: 2_000, retryCapMs: 30_000 }),
      random: () => 0.5,
      executors: {
        ai: aiExecutor({
          provider: gateway,
          model: 'alpha-small',
          maxTokens: 256,
          timeoutMs: 15_000,
        }),
      },
    }).runHandler(lease, ctx());
    expect(gateway.requests.map((r) => [r.callPhase, r.cacheAllowed, r.cacheScope])).toEqual([
      ['first', true, 'ws_default'],
      ['repair', undefined, undefined],
    ]);
    const status = await db.pool.query<{ status: string }>(
      'SELECT status FROM runs WHERE id = $1',
      [runId],
    );
    expect(status.rows[0]?.status).toBe('succeeded');
  });
});
