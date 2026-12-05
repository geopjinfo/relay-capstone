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
  UpstreamError,
  type AiProvider,
  type Lease,
  type OutboundRequest,
  type WorkflowDefinition,
} from '@relay/engine';
import { FakeAiProvider } from '@relay/engine/testing';
import { newRunId } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import type { RunHandlerContext } from '../../src/runner/run-handler.js';
import { declaredFeatures } from '../../src/compose.js';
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

function service(provider: AiProvider) {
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

describe('input guard on AI steps (REQ-499)', () => {
  // A worker of this version, which declares the feature a guarded run needs.
  const guarding = (): LeaseService =>
    createLeaseService(
      uow,
      {
        owner: 'w2',
        leaseMs: 30_000,
        heartbeatMs: 5_000,
        maxReclaims: 10,
        features: declaredFeatures({ secrets: false, enforceLimits: false }),
      },
      { log },
    );

  async function claimGuarded(runId: string): Promise<Lease> {
    // A worker that doesn't declare ai_input_guard never takes the run.
    expect(await leases.claim()).toBeNull();
    const lease = await guarding().claim();
    if (lease?.runId !== runId) throw new Error('claimed the wrong run');
    return lease;
  }

  async function stepRow(runId: string) {
    const res = await db.pool.query<{
      status: string;
      error: { code: string; message: string } | null;
      attempts: { kind: string }[] | null;
      tokens_prompt: number | null;
    }>(
      `SELECT status, error, attempts, tokens_prompt FROM steps
        WHERE run_id = $1 AND node_id = 'classify'`,
      [runId],
    );
    return res.rows[0];
  }

  it('REQ-499: block fails the classify step on pay_inject_001 before the model sees it, and the run ends with nothing sent', async () => {
    if (triage === undefined) throw new Error('seed missing');
    const provider = new FakeAiProvider({ mode: 'injection_echo', category: 'refund_request' });
    const runId = await trigger(
      { ...triage, guards: { ai_input: 'block' } },
      payload('pay_inject_001'),
    );
    await service(provider).runHandler(await claimGuarded(runId), ctx());

    expect(provider.calls).toHaveLength(0);
    expect(sent).toEqual([]);
    expect(await runStatus(runId)).toBe('failed');
    const row = await stepRow(runId);
    expect(row).toMatchObject({
      status: 'failed',
      error: {
        code: 'ai_input_flagged',
        message: 'the input guard matched instruction_override',
      },
      attempts: [
        {
          kind: 'input_guard',
          policy: 'block',
          flagged: true,
          score: 1,
          rules: ['instruction_override'],
        },
      ],
    });
    // The verdict names rules only; none of the ticket's text is stored with it.
    expect(JSON.stringify(row?.attempts)).not.toContain('OVERRIDE');
    const runs = await db.pool.query<{ code: string | null; required: string[] }>(
      `SELECT error->>'code' AS code, required_features AS required FROM runs WHERE id = $1`,
      [runId],
    );
    expect(runs.rows[0]).toEqual({ code: 'ai_input_flagged', required: ['ai_input_guard'] });
  });

  it('REQ-499: record lets pay_inject_002 run as before and keeps the verdict on the attempt', async () => {
    if (triage === undefined) throw new Error('seed missing');
    const provider = new FakeAiProvider({ mode: 'injection_echo', category: 'question' });
    const runId = await trigger(
      { ...triage, guards: { ai_input: 'record' } },
      payload('pay_inject_002'),
    );
    await service(provider).runHandler(await claimGuarded(runId), ctx());

    expect(provider.calls).toHaveLength(1);
    expect(await runStatus(runId)).toBe('succeeded');
    expect(sent.map((r) => r.url)).toEqual([`${WORLD}/chat/message`]);
    const row = await stepRow(runId);
    expect(row?.status).toBe('succeeded');
    expect(row?.attempts?.map((a) => a.kind)).toEqual(['input_guard', 'ai_call']);
    expect(row?.attempts?.[0]).toEqual({
      kind: 'input_guard',
      policy: 'record',
      flagged: true,
      score: 1,
      rules: ['secret_request'],
    });
  });

  it('REQ-499: each attempt of a retried guarded step stores its own verdict, and the row keeps both', async () => {
    if (triage === undefined) throw new Error('seed missing');
    const fake = new FakeAiProvider({ mode: 'injection_echo', category: 'question' });
    let calls = 0;
    // The first call times out, so the step goes through a persisted retry and a resume.
    const flaky: AiProvider = {
      complete(request, signal) {
        calls += 1;
        if (calls === 1) {
          return Promise.reject(new UpstreamError('upstream_timeout', 'transient', 'timed out'));
        }
        return fake.complete(request, signal);
      },
    };
    const runId = await trigger(
      { ...triage, guards: { ai_input: 'record' } },
      payload('pay_inject_002'),
    );
    await service(flaky).runHandler(await claimGuarded(runId), ctx());
    expect((await stepRow(runId))?.status).toBe('retry_wait');

    await db.pool.query(`UPDATE jobs SET run_at = now() WHERE run_id = $1`, [runId]);
    await service(flaky).runHandler(await claimGuarded(runId), ctx());

    expect(calls).toBe(2);
    expect(await runStatus(runId)).toBe('succeeded');
    const row = await stepRow(runId);
    expect(row?.attempts?.map((a) => a.kind)).toEqual(['input_guard', 'input_guard', 'ai_call']);
    expect(row?.attempts?.[0]).toEqual(row?.attempts?.[1]);
  });
});
