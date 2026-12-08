import { readFileSync } from 'node:fs';
import { pino } from 'pino';
import { z } from 'zod';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  createKnowledgeBaseRepository,
  createKnowledgeReader,
  createPool,
  createRepositories,
  createUnitOfWork,
  DEFAULT_SCOPE,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import {
  conditionExecutor,
  createMockEmbedder,
  loadCatalogs,
  mockEmbed,
  retrieveExecutor,
  retryPolicy,
  validateDefinition,
  type WorkflowDefinition,
} from '@relay/engine';
import { newRunId } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import type { RunHandlerContext } from '../../src/services/run-handler.js';
import { declaredFeatures, runnableExtensionTypes } from '../../src/compose.js';
import { createLeaseService, type LeaseService } from '../../src/services/lease-service.js';
import { createStepService } from '../../src/services/step-service.js';

// REQ-475 part three, D-1665: a retrieve step through the worker's step service, searching a
// knowledge base in the pgvector tables with the offline mock embedder.
const catalogs = loadCatalogs(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
  { extension: true },
);
const log = pino({ level: 'silent' });
const embedder = createMockEmbedder();

let db: TestDatabase;
let pool: { end(): Promise<void> };
let uow: UnitOfWork<Repositories>;
let knowledge: ReturnType<typeof createKnowledgeReader>;
let leases: LeaseService;
let plain: LeaseService;
let seq = 0;

const ctx = (): RunHandlerContext => ({
  signal: new AbortController().signal,
  log,
  exclusive: (fn) => fn(),
});

const service = () =>
  createStepService({
    enforceLimits: false,
    uow,
    catalog: catalogs.pack,
    extension: catalogs.extension,
    stepCeiling: 1_000,
    retry: retryPolicy({ httpMaxRetries: 0, retryBaseMs: 2_000, retryCapMs: 30_000 }),
    random: () => 0.5,
    executors: {
      condition: conditionExecutor,
      retrieve: retrieveExecutor({ knowledge, embedder }),
    },
  });

const lease = (owner: string, types: readonly string[]) =>
  createLeaseService(
    uow,
    {
      owner,
      leaseMs: 30_000,
      heartbeatMs: 5_000,
      maxReclaims: 10,
      features: declaredFeatures({
        secrets: false,
        enforceLimits: false,
        extensionNodeTypes: types,
      }),
    },
    { log },
  );

const PASSAGES = [
  'Refunds. A refund reaches the customer within five business days of approval.',
  'Shipping. Orders ship from Rotterdam; delivery to Canada takes ten days.',
  'Returns. Items can be returned within thirty days in their original packaging.',
];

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
  knowledge = createKnowledgeReader(createDb(p));
  const listed = catalogs.extension?.nodeTypes ?? [];
  leases = lease('w1', runnableExtensionTypes(listed, { operations: false, knowledge: true }));
  plain = lease('w0', runnableExtensionTypes(listed, { operations: false }));
  const repo = createKnowledgeBaseRepository(createDb(p), DEFAULT_SCOPE);
  await repo.create('handbook', embedder.model, null);
  for (const [i, text] of PASSAGES.entries())
    await repo.addDocument(
      'handbook',
      {
        title: `Policy ${String(i)}`,
        source: `policy-${String(i)}.md`,
        bytes: Buffer.byteLength(text),
        chunks: [{ text, embedding: mockEmbed(text) }],
      },
      null,
    );
  await repo.create('old-model', 'text-embedding-ada-002', null);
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

function definition(kb: string): WorkflowDefinition {
  seq += 1;
  return {
    id: `wf_retrieve_${String(seq)}`,
    name: 'Retrieve test',
    trigger: { type: 'manual' },
    entry: 'find',
    limits: { max_steps: 10 },
    nodes: [
      {
        id: 'find',
        type: 'retrieve',
        params: { knowledge_base: kb, query: '{{trigger.body.question}}', top_k: 2 },
        next: 'check',
      },
      {
        id: 'check',
        type: 'condition',
        params: { left: '{{nodes.find.output.passages.0.title}}', op: 'equals', right: 'Policy 1' },
        on_true: null,
        on_false: null,
      },
    ],
  };
}

async function queue(def: WorkflowDefinition, input: Record<string, unknown>): Promise<string> {
  const checked = validateDefinition(def, catalogs.pack, { extension: catalogs.extension });
  if (!checked.ok) throw new Error(`invalid test definition: ${JSON.stringify(checked.errors)}`);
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
      input,
      traceId: 'a'.repeat(32),
      traceParent: null,
    });
    if (created.kind !== 'created') throw new Error(`trigger refused: ${created.kind}`);
    await r.jobs.enqueue(runId);
    return { ok: true };
  });
  return runId;
}

async function state(runId: string) {
  const run = await db.pool.query<{ status: string; error: { code: string } | null }>(
    'SELECT status, error FROM runs WHERE id = $1',
    [runId],
  );
  const steps = await db.pool.query<{
    step_seq: number;
    status: string;
    idempotency_key: string | null;
    output: unknown;
  }>(
    'SELECT step_seq, status, idempotency_key, output FROM steps WHERE run_id = $1 ORDER BY step_seq',
    [runId],
  );
  return { run: run.rows[0], steps: steps.rows };
}

describe('retrieve in the worker (REQ-475 part three)', () => {
  it('REQ-475: only a worker that can search knowledge bases claims a run holding retrieve', async () => {
    const runId = await queue(definition('handbook'), { question: 'shipping to canada' });
    const required = await db.pool.query<{ required_features: string[] }>(
      'SELECT required_features FROM runs WHERE id = $1',
      [runId],
    );
    expect(await knowledge.available()).toBe(true);
    expect(required.rows[0]?.required_features).toEqual(['retrieve_step']);
    expect(await plain.claim()).toBeNull();
    expect((await leases.claim())?.runId).toBe(runId);
  });

  it('REQ-475: the step finds the passage sharing the question words, as a read with no key, and the next step reads it', async () => {
    const runId = await queue(definition('handbook'), {
      question: 'how long does delivery to canada take',
    });
    const claimed = await leases.claim();
    if (claimed?.runId !== runId) throw new Error('claimed the wrong run');
    await service().runHandler(claimed, ctx());
    const s = await state(runId);
    expect(s.run?.status).toBe('succeeded');
    expect(s.steps[0]).toMatchObject({ step_seq: 1, status: 'succeeded', idempotency_key: null });
    const output = z
      .object({
        count: z.number(),
        passages: z.array(
          z.object({ text: z.string(), title: z.string(), source: z.string(), score: z.number() }),
        ),
      })
      .parse(s.steps[0]?.output);
    expect(output.count).toBe(2);
    expect(output.passages[0]).toMatchObject({
      text: PASSAGES[1],
      title: 'Policy 1',
      source: 'policy-1.md',
    });
    expect(output.passages[0]?.score).toBeGreaterThan(output.passages[1]?.score ?? 1);
    expect(s.steps[1]?.output).toMatchObject({ result: true });
  });

  it('REQ-475: a base filled by another model fails the run once, with knowledge_base_unavailable', async () => {
    const runId = await queue(definition('old-model'), { question: 'refunds' });
    const claimed = await leases.claim();
    if (claimed?.runId !== runId) throw new Error('claimed the wrong run');
    await service().runHandler(claimed, ctx());
    const s = await state(runId);
    expect(s.run).toMatchObject({
      status: 'failed',
      error: { code: 'knowledge_base_unavailable' },
    });
    expect(s.steps).toHaveLength(1);
  });
});
