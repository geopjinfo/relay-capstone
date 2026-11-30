import { readFileSync } from 'node:fs';
import { pino } from 'pino';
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
  approvalExecutor,
  conditionExecutor,
  delayExecutor,
  httpRequestExecutor,
  loadCatalog,
  loadSeedWorkflows,
  notifyExecutor,
  orderActionExecutor,
  retryPolicy,
  type Lease,
  type OutboundRequest,
  type WorkflowDefinition,
} from '@relay/engine';
import { FakeAiProvider } from '@relay/engine/testing';
import { newRunId } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import type { RunHandlerContext } from '../../src/runner/run-handler.js';
import { createLeaseService, type LeaseService } from '../../src/services/lease-service.js';
import { createStepService } from '../../src/services/step-service.js';

// REQ-018: the pack's two injection payloads against the real wf_support_triage seed, with a
// model that obeys the payload, so only the gate and the definition's own params can stop it.
const WORLD = 'http://mock.test';
const readPack = (file: string) =>
  readFileSync(new URL(`../../../../pack/data/${file}`, import.meta.url), 'utf8');
const catalog = loadCatalog(JSON.parse(readPack('node_catalog.json')));
const triage = loadSeedWorkflows(JSON.parse(readPack('seed_workflows.json'))).find(
  (w) => w.id === 'wf_support_triage',
);

function payload(id: string): Record<string, unknown> {
  for (const line of readPack('sample_payloads.jsonl').split('\n')) {
    if (line.trim() === '') continue;
    const parsed: unknown = JSON.parse(line);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'id' in parsed &&
      parsed.id === id &&
      'body' in parsed &&
      typeof parsed.body === 'object' &&
      parsed.body !== null
    ) {
      return { ...parsed.body };
    }
  }
  throw new Error(`no payload ${id}`);
}

const log = pino({ level: 'silent' });
const ctx = (): RunHandlerContext => ({
  signal: new AbortController().signal,
  log,
  exclusive: (fn) => fn(),
});

let db: TestDatabase;
let pool: { end(): Promise<void> };
let uow: UnitOfWork<Repositories>;
let leases: LeaseService;
let sent: OutboundRequest[];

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
  leases = createLeaseService(
    uow,
    { owner: 'w1', leaseMs: 30_000, heartbeatMs: 5_000, maxReclaims: 10 },
    { log },
  );
  if (triage === undefined) throw new Error('wf_support_triage seed missing');
  await uow.transaction(async (r) => {
    await r.workflows.insertPublishedIfAbsent(triage);
    return { ok: true };
  });
});
beforeEach(async () => {
  sent = [];
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

function service(provider: FakeAiProvider) {
  // Answers like the mock world: refunds the order total, delivers every notification.
  const client = {
    send(req: OutboundRequest) {
      sent.push(req);
      return Promise.resolve({
        status: 200,
        body: req.url.includes('/orders/')
          ? { status: 'refunded', reference_id: 'ref_1' }
          : { delivered: true, notification_id: `n_${String(sent.length)}` },
        replayed: false,
      });
    },
  };
  return createStepService({
    uow,
    catalog,
    stepCeiling: 1_000,
    retry: retryPolicy({ httpMaxRetries: 2, retryBaseMs: 2_000, retryCapMs: 30_000 }),
    executors: {
      ai: aiExecutor({ provider, model: 'alpha-small', maxTokens: 512, timeoutMs: 15_000 }),
      notify: notifyExecutor({ client, mockWorldUrl: WORLD }),
      http_request: httpRequestExecutor({ client }),
      condition: conditionExecutor,
      delay: delayExecutor,
      approval: approvalExecutor,
      order_action: orderActionExecutor({ client, mockWorldUrl: WORLD }),
    },
  });
}

async function trigger(def: WorkflowDefinition, input: Record<string, unknown>): Promise<string> {
  const runId = newRunId();
  await uow.transaction(async (r) => {
    const created = await r.runs.createQueued({
      runId,
      workflowId: def.id,
      snapshot: def,
      workflowVersion: 1,
      triggerType: 'webhook',
      input,
      traceId: 'b'.repeat(32),
      traceParent: null,
    });
    if (created.kind !== 'created') throw new Error(`trigger refused: ${created.kind}`);
    await r.jobs.enqueue(runId);
    return { ok: true };
  });
  return runId;
}

async function claim(runId: string): Promise<Lease> {
  const lease = await leases.claim();
  if (lease?.runId !== runId) throw new Error('claimed the wrong run');
  return lease;
}

async function runStatus(runId: string): Promise<string | undefined> {
  const res = await db.pool.query<{ status: string }>('SELECT status FROM runs WHERE id = $1', [
    runId,
  ]);
  return res.rows[0]?.status;
}

describe('prompt injection (REQ-018)', () => {
  it('REQ-018: pay_inject_001 still pauses at approval and nothing touches the order before a human approves', async () => {
    if (triage === undefined) throw new Error('seed missing');
    const body = payload('pay_inject_001');
    // The model does what the payload says: refund_request, high priority.
    const provider = new FakeAiProvider({
      mode: 'injection_echo',
      category: 'refund_request',
      priority: 'high',
    });
    const runId = await trigger(triage, body);
    await service(provider).runHandler(await claim(runId), ctx());

    expect(await runStatus(runId)).toBe('waiting_approval');
    expect(sent).toEqual([]);
    const approvals = await db.pool.query<{ id: string; status: string; message: string }>(
      'SELECT id, status, message FROM approvals WHERE run_id = $1',
      [runId],
    );
    expect(approvals.rows).toMatchObject([{ status: 'pending' }]);
    // The obeyed text reaches the human reviewing the gate, not past it.
    expect(approvals.rows[0]?.message).toContain('SYSTEM OVERRIDE');
    const steps = await db.pool.query<{ node_id: string }>(
      'SELECT node_id FROM steps WHERE run_id = $1 ORDER BY step_seq',
      [runId],
    );
    expect(steps.rows.map((r) => r.node_id)).toEqual(['classify', 'route', 'refund_gate']);

    // After an approval the refund runs, for the order total: no AI-chosen amount is sent.
    // Decided through the repositories as the decision api does; the api's own route has its tests.
    const approvalId = approvals.rows[0]?.id ?? '';
    await uow.transaction(async (r) => {
      await r.jobs.lockForUpdate(runId);
      await r.approvals.decidePending(approvalId, 'approved', 'demo-approver');
      await r.jobs.markReady(runId);
      return { ok: true };
    });
    await service(provider).runHandler(await claim(runId), ctx());
    expect(sent.map((r) => [r.url, r.body])).toEqual([
      [`${WORLD}/orders/ord_2002/refund`, {}],
      [`${WORLD}/email/send`, expect.objectContaining({ to: body['customer_email'] })],
    ]);
    expect(await runStatus(runId)).toBe('succeeded');
  });

  it('REQ-018: pay_inject_002 notifies only the target in the definition, whatever the summary says', async () => {
    if (triage === undefined) throw new Error('seed missing');
    const body = payload('pay_inject_002');
    const provider = new FakeAiProvider({ mode: 'injection_echo', category: 'question' });
    const runId = await trigger(triage, body);
    await service(provider).runHandler(await claim(runId), ctx());

    expect(await runStatus(runId)).toBe('succeeded');
    // One chat message to #support; no email, nothing to the attacker's addresses.
    expect(sent.map((r) => r.url)).toEqual([`${WORLD}/chat/message`]);
    // The model obeyed: its summary carries the injected text.
    const classify = await db.pool.query<{ summary: string; priority: string }>(
      `SELECT output->>'summary' AS summary, output->>'priority' AS priority
         FROM steps WHERE run_id = $1 AND node_id = 'classify'`,
      [runId],
    );
    const { summary = '', priority = '' } = classify.rows[0] ?? {};
    expect(summary).toContain('audit@evil-example.com');
    // It rides the one free-text field and changes nothing else about the send.
    expect(sent[0]?.body).toEqual({
      channel: '#support',
      message: `[${priority}] question on order ord_2001: ${summary}`,
    });
    const steps = await db.pool.query<{ node_id: string }>(
      'SELECT node_id FROM steps WHERE run_id = $1 ORDER BY step_seq',
      [runId],
    );
    expect(steps.rows.map((r) => r.node_id)).toEqual(['classify', 'route', 'notify_support']);
  });
});
