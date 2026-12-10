import { randomBytes } from 'node:crypto';
import type pg from 'pg';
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
import { FakeAiProvider } from '@relay/engine/testing';
import {
  aiExecutor,
  loadCatalog,
  retryPolicy,
  validateDefinition,
  type AiProvider,
  type WorkflowDefinition,
} from '@relay/engine';
import { newRunId, readJob } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import type { RunHandlerContext } from '../../src/services/run-handler.js';
import {
  createLeaseService,
  type ClaimedLease,
  type LeaseService,
} from '../../src/services/lease-service.js';
import { createStepService } from '../../src/services/step-service.js';
import type { AiBudgetHolds } from '../../src/services/budget-hold.js';
import type { AiKeyChoice } from '../../src/services/ai-key-policy.js';
import { acrossWorkspaces, inWorkspace, workerScope } from '../../src/tenancy/worker-scope.js';

// REQ-752 part three (D-2260, D-2261): in multi mode a step on the operator's key holds its most
// expensive outcome against the org plan's AI spend limit before it calls the model. The step
// service runs as a relay_worker login in its lease's workspace, as the poll loop runs it, so the
// definer function's grant and its workspace check are proven.

const suffix = randomBytes(4).toString('hex');
const WORKER_LOGIN = `relay_worker_pa_${suffix}`;
const PASSWORD = randomBytes(12).toString('hex');
const log = pino({ level: 'silent' });
const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
// $1 per million tokens either way, so a hold in micro-dollars is its token count.
const HOLDS: AiBudgetHolds = { model: 'plan-test-model', maxTokens: 512, timeoutMs: 15_000 };

let db: TestDatabase;
let pools: { end(): Promise<void> }[] = [];
let owner: UnitOfWork<Repositories>;
let worker: UnitOfWork<Repositories>;
let workerPool: pg.Pool;
// The workspace the owner's writes land in, through the runs and workflows column defaults.
let ownerWs = 'ws_default';
let leases: LeaseService;
let seq = 0;

const triage = {
  id: 'classify',
  type: 'ai',
  params: {
    prompt: 'Classify: {{trigger.body.message}}',
    output_schema: {
      type: 'object',
      properties: {
        category: { type: 'string', enum: ['refund_request', 'complaint', 'question'] },
        priority: { type: 'string', enum: ['low', 'medium', 'high'] },
        summary: { type: 'string', maxLength: 300 },
      },
      required: ['category', 'priority', 'summary'],
      additionalProperties: false,
    },
  },
} as const;

function urlAs(login: string): string {
  const u = new URL(db.url);
  u.username = login;
  u.password = PASSWORD;
  return u.toString();
}

function poolFor(url: string): pg.Pool {
  const p = createPool(
    {
      connectionString: url,
      max: 4,
      applicationName: 'relay-worker:plan-ai',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  pools.push(p);
  return p;
}

const ctx = (): RunHandlerContext => ({
  signal: new AbortController().signal,
  log,
  exclusive: (fn) => fn(),
});

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(
    `CREATE ROLE ${WORKER_LOGIN} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_worker`,
  );
  owner = createUnitOfWork(createDb(poolFor(db.url)), createRepositories, {
    workspaceId: () => ownerWs,
  });
  workerPool = poolFor(urlAs(WORKER_LOGIN));
  worker = createUnitOfWork(createDb(workerPool), createRepositories, { workspaceId: workerScope });
  leases = createLeaseService(
    worker,
    // Claims routed runs too, so a routed step reaches the step service.
    {
      owner: 'w1',
      leaseMs: 30_000,
      heartbeatMs: 5_000,
      maxReclaims: 10,
      features: ['ai_routes'],
    },
    { log },
  );
  await db.pool.query(`
    INSERT INTO ai_prices (model, effective_from, input_per_million_micros, output_per_million_micros, source)
      VALUES ('plan-test-model', now() - interval '1 day', 1000000, 1000000, 'test');
    INSERT INTO organizations (id, name) VALUES ('org_other', 'Other');
    INSERT INTO workspaces (id, org_id, name) VALUES ('ws_sibling', 'org_default', 'Sibling'),
      ('ws_other', 'org_other', 'Other')`);
});
beforeEach(async () => {
  ownerWs = 'ws_default';
  await db.pool.query(`UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL;
    DELETE FROM ai_budget_holds; DELETE FROM ai_budgets; DELETE FROM ai_cost_ledger;
    UPDATE org_plans SET limits = '{}' WHERE org_id = 'org_default'`);
});
afterAll(async () => {
  for (const p of pools) await p.end();
  pools = [];
  await db.pool.query(`DROP ROLE IF EXISTS ${WORKER_LOGIN}`);
  await db.drop();
});

const planLimit = (limit: unknown) =>
  db.pool.query(
    `UPDATE org_plans SET limits = jsonb_build_object('ai_spend_micros_per_month', $1::jsonb)
     WHERE org_id = 'org_default'`,
    [JSON.stringify(limit)],
  );

/** A booked call in another run, as an earlier step this month left it; operator's key unless said. */
const booked = (workspaceId: string, micros: number, at = 'now()', operatorKey = true) =>
  db.pool.query(
    `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
       node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
       cost_source, created_at, operator_key)
     VALUES ($1, 'wf_x', $2, 1, 1, 1, 'n', 'm', 'm', 1, 1, $3, 'provider', ${at}, $4)`,
    [workspaceId, newRunId(), micros, operatorKey],
  );

async function trigger(def: WorkflowDefinition, workspaceId = 'ws_default'): Promise<string> {
  ownerWs = workspaceId;
  const checked = validateDefinition(def, catalog, { aiRoutes: true });
  if (!checked.ok) throw new Error(`invalid test definition: ${JSON.stringify(checked.errors)}`);
  const runId = newRunId();
  await owner.transaction(async (r) => {
    await r.workflows.create(def);
    await r.workflows.publish(def.id, def);
    const created = await r.runs.createQueued({
      runId,
      workflowId: def.id,
      snapshot: def,
      workflowVersion: 1,
      triggerType: 'manual',
      input: { message: 'hi' },
      traceId: 'a'.repeat(32),
      traceParent: null,
    });
    if (created.kind !== 'created') throw new Error(`trigger refused: ${created.kind}`);
    await r.jobs.enqueue(runId);
    return { ok: true };
  });
  return runId;
}

function definition(extra: Partial<WorkflowDefinition> = {}): WorkflowDefinition {
  seq += 1;
  return {
    id: `wf_plan_ai_${String(seq)}`,
    name: 'Plan AI spend test',
    trigger: { type: 'manual' },
    entry: 'classify',
    limits: { max_steps: 5 },
    nodes: [triage],
    ...extra,
  };
}

async function claim(runId: string): Promise<ClaimedLease> {
  const lease = await acrossWorkspaces(() => leases.claim());
  if (lease?.runId !== runId) throw new Error('claimed the wrong run');
  return lease;
}

interface RunOpts {
  readonly multi: boolean;
  readonly budgets?: boolean;
  /** The key policy's answer in multi mode (REQ-754); the operator's key unless said. */
  readonly key?: AiKeyChoice;
}

/** `multi` builds the step service as a multi-mode worker with a real key does; else single's. */
function service(provider: AiProvider, opts: RunOpts) {
  const key = opts.key ?? { kind: 'operator' };
  return createStepService({
    uow: worker,
    catalog,
    stepCeiling: 1_000,
    costLedger: true,
    retry: retryPolicy({ httpMaxRetries: 2, retryBaseMs: 2_000, retryCapMs: 30_000 }),
    random: () => 0.5,
    executors: {
      ai: aiExecutor({ provider, model: HOLDS.model, maxTokens: 512, timeoutMs: 15_000 }),
    },
    ...(opts.multi ? { planAiSpend: HOLDS, aiKeys: { choose: () => Promise.resolve(key) } } : {}),
    ...(opts.budgets === true ? { aiBudgets: HOLDS } : {}),
  });
}

/** Runs one attempt in its lease's workspace, as the poll loop does. */
async function runLease(lease: ClaimedLease, provider: AiProvider, opts: RunOpts): Promise<void> {
  await inWorkspace(lease.workspaceId, () => service(provider, opts).runHandler(lease, ctx()));
}

async function runOnce(runId: string, provider: AiProvider, opts: RunOpts): Promise<void> {
  await runLease(await claim(runId), provider, opts);
}

/** What one attempt of the test step holds, at $1 per million tokens. */
async function holdPrice(): Promise<number> {
  await planLimit(1_000_000_000);
  let price = 0;
  const runId = await trigger(definition());
  const fake = new FakeAiProvider({ mode: 'canned' });
  await runOnce(
    runId,
    {
      complete: async (req, signal) => {
        const res = await db.pool.query<{ hold_micros: string }>(
          'SELECT hold_micros FROM ai_budget_holds WHERE run_id = $1',
          [runId],
        );
        price = Number(res.rows[0]?.hold_micros ?? 0);
        return fake.complete(req, signal);
      },
    },
    { multi: true },
  );
  await db.pool.query('DELETE FROM ai_cost_ledger');
  if (price <= 0) throw new Error('the probe step held nothing');
  return price;
}

const liveHolds = async (runId: string) =>
  (
    await db.pool.query<{ plan_hold: boolean; live: boolean }>(
      'SELECT plan_hold, expires_at > now() AS live FROM ai_budget_holds WHERE run_id = $1',
      [runId],
    )
  ).rows;

async function state(runId: string) {
  const run = await db.pool.query<{
    status: string;
    error: { code: string; message: string } | null;
  }>('SELECT status, error FROM runs WHERE id = $1', [runId]);
  const steps = await db.pool.query<{ status: string; attempt: number; error: unknown }>(
    'SELECT status, attempt, error FROM steps WHERE run_id = $1 ORDER BY step_seq',
    [runId],
  );
  const ledger = await db.pool.query('SELECT 1 FROM ai_cost_ledger WHERE run_id = $1', [runId]);
  const holds = await db.pool.query('SELECT 1 FROM ai_budget_holds WHERE run_id = $1', [runId]);
  return {
    run: run.rows[0],
    steps: steps.rows,
    booked: ledger.rowCount,
    holds: holds.rowCount,
    job: await readJob(db.pool, runId),
  };
}

describe('plan AI spend limit in the worker (REQ-752)', () => {
  it("REQ-752: an org at its plan's AI spend limit fails the step plan_limit_reached, permanent, and calls nothing", async () => {
    await planLimit(5_000);
    // Spent in another workspace of the same org: the limit is the org's.
    await booked('ws_sibling', 4_999);
    const provider = new FakeAiProvider({ mode: 'canned' });
    const runId = await trigger(definition());
    await runOnce(runId, provider, { multi: true });
    expect(provider.calls).toHaveLength(0);
    const s = await state(runId);
    expect(s.run).toMatchObject({ status: 'failed', error: { code: 'plan_limit_reached' } });
    expect(s.run?.error?.message).toContain(
      "the org's plan allows $0.005000 of AI spend a month (plan.limits.ai_spend_micros_per_month): $0.004999 spent",
    );
    // One attempt, no retry scheduled: the job is done, not waiting for a backoff.
    expect(s.steps).toMatchObject([{ status: 'failed', attempt: 1 }]);
    expect(s.job.state).toBe('done');
    expect(s.booked).toBe(0);
    expect(s.holds).toBe(0);
  });

  it("REQ-752: another org's spend and last month's spend don't count, and a step that fits runs and drops its hold", async () => {
    await planLimit(1_000_000);
    await booked('ws_other', 5_000_000);
    await booked('ws_sibling', 5_000_000, `date_trunc('month', now()) - interval '1 day'`);
    const provider = new FakeAiProvider({ mode: 'canned' });
    let heldDuringCall: number | null = null;
    const watching: AiProvider = {
      complete: async (req, signal) => {
        heldDuringCall = (await state(runId)).holds;
        return provider.complete(req, signal);
      },
    };
    const runId = await trigger(definition());
    await runOnce(runId, watching, { multi: true });
    expect(heldDuringCall).toBe(1);
    const s = await state(runId);
    expect(s.run?.status).toBe('succeeded');
    expect(s.booked).toBe(1);
    expect(s.holds).toBe(0);
  });

  it("REQ-752: live holds anywhere in the org count against the plan, expired ones don't", async () => {
    await planLimit(1_000_000);
    await db.pool.query(
      `INSERT INTO ai_budget_holds (run_id, step_seq, attempt, workspace_id, workflow_id, hold_micros, expires_at, plan_hold)
       VALUES ('run_live_sibling', 1, 1, 'ws_sibling', 'wf_x', 999000, now() + interval '1 minute', true),
              ('run_gone_sibling', 1, 1, 'ws_sibling', 'wf_x', 999000, now() - interval '1 second', true),
              ('run_live_other', 1, 1, 'ws_other', 'wf_x', 999000, now() + interval '1 minute', true)`,
    );
    const blocked = await trigger(definition());
    await runOnce(blocked, new FakeAiProvider({ mode: 'canned' }), { multi: true });
    const s = await state(blocked);
    expect(s.run?.error?.code).toBe('plan_limit_reached');
    expect(s.run?.error?.message).toContain('$0.999000 held');
    await db.pool.query(`DELETE FROM ai_budget_holds WHERE run_id = 'run_live_sibling'`);
    const fits = await trigger(definition());
    await runOnce(fits, new FakeAiProvider({ mode: 'canned' }), { multi: true });
    expect((await state(fits)).run?.status).toBe('succeeded');
  });

  it("REQ-752: the plan is checked before the workspace's budgets, and a plan with room leaves them to refuse", async () => {
    await planLimit(1_000);
    await db.pool.query(
      `INSERT INTO ai_budgets (workspace_id, scope, workflow_id, limit_micros)
       VALUES ('ws_default', 'workspace', '', 1000)`,
    );
    const first = await trigger(definition());
    await runOnce(first, new FakeAiProvider({ mode: 'canned' }), { multi: true, budgets: true });
    expect((await state(first)).run?.error?.code).toBe('plan_limit_reached');
    await planLimit(1_000_000_000);
    const second = await trigger(definition());
    await runOnce(second, new FakeAiProvider({ mode: 'canned' }), { multi: true, budgets: true });
    expect((await state(second)).run?.error?.code).toBe('ai_budget_exceeded');
  });

  it('REQ-752: no limit on the key, or a null one, holds nothing and refuses nothing', async () => {
    for (const limits of ['{}', '{"ai_spend_micros_per_month": null}']) {
      await db.pool.query(`UPDATE org_plans SET limits = $1::jsonb WHERE org_id = 'org_default'`, [
        limits,
      ]);
      const runId = await trigger(definition());
      await runOnce(runId, new FakeAiProvider({ mode: 'canned' }), { multi: true });
      expect((await state(runId)).run?.status).toBe('succeeded');
    }
  });

  it("REQ-752: a routed step runs on the workspace's own key and is not held to the plan", async () => {
    await planLimit(0);
    const provider = new FakeAiProvider({ mode: 'canned' });
    const runId = await trigger(definition({ ai_routes: { classify: 'own-route' } }));
    await runOnce(runId, provider, { multi: true });
    const s = await state(runId);
    // This worker can't open run keys, so the step waits to retry; it took no plan hold.
    expect(s.steps[0]?.error).toMatchObject({ code: 'secret_unavailable' });
    expect(s.run?.error?.code).not.toBe('plan_limit_reached');
    expect(s.holds).toBe(0);
  });

  it('REQ-752: a stored limit that is not a whole number fails the step permanent plan_limit_unreadable, never unlimited', async () => {
    for (const limit of ['lots', 1.5, -1]) {
      await planLimit(limit);
      const provider = new FakeAiProvider({ mode: 'canned' });
      const runId = await trigger(definition());
      await runOnce(runId, provider, { multi: true });
      expect(provider.calls).toHaveLength(0);
      const s = await state(runId);
      expect(s.run).toMatchObject({ status: 'failed', error: { code: 'plan_limit_unreadable' } });
      // One attempt and the job done: no backoff retry, nothing left to reclaim.
      expect(s.steps).toMatchObject([{ status: 'failed', attempt: 1 }]);
      expect(s.job.state).toBe('done');
      expect(s.holds).toBe(0);
    }
  });

  it('REQ-752: single mode reads no plan: a spent or unreadable limit changes nothing and nothing is held', async () => {
    for (const limit of [0, 'lots']) {
      await planLimit(limit);
      const provider = new FakeAiProvider({ mode: 'canned' });
      const runId = await trigger(definition());
      await runOnce(runId, provider, { multi: false });
      expect(provider.calls).toHaveLength(1);
      const s = await state(runId);
      expect(s.run?.status).toBe('succeeded');
      expect(s.booked).toBe(1);
      expect(s.holds).toBe(0);
    }
  });

  it("REQ-752: two workers in two of the org's workspaces race for the last of the limit and only one passes, with plan and budgets both on", async () => {
    const price = await holdPrice();
    await planLimit(price);
    // Budgets in both workspaces, so each hold takes the org's lock and then its workspace's.
    await db.pool.query(
      `INSERT INTO ai_budgets (workspace_id, scope, workflow_id, limit_micros)
       VALUES ('ws_default', 'workspace', '', 1000000000), ('ws_sibling', 'workspace', '', 1000000000)`,
    );
    const a = await trigger(definition(), 'ws_default');
    const b = await trigger(definition(), 'ws_sibling');
    const first = await acrossWorkspaces(() => leases.claim());
    const second = await acrossWorkspaces(() => leases.claim());
    if (first === null || second === null) throw new Error('both runs should be claimed');
    expect(new Set([first.workspaceId, second.workspaceId])).toEqual(
      new Set(['ws_default', 'ws_sibling']),
    );
    const fake = new FakeAiProvider({ mode: 'canned' });
    // The one that holds keeps its hold live until the other has ended, so they truly overlap.
    const otherEnded = async () => {
      for (let i = 0; i < 200; i += 1) {
        const res = await db.pool.query(
          `SELECT 1 FROM runs WHERE id = ANY($1) AND status = 'failed'`,
          [[a, b]],
        );
        if (res.rowCount === 1) return;
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    const holding: AiProvider = {
      complete: async (req, signal) => {
        await otherEnded();
        return fake.complete(req, signal);
      },
    };
    const opts = { multi: true, budgets: true } as const;
    // Hold the org's lock from outside until both attempts wait on it, so both are inside their
    // hold checkpoints at once and the lock alone decides which one fits.
    const gate = await db.pool.connect();
    let both = 0;
    try {
      await gate.query(
        `SELECT pg_advisory_lock(hashtextextended('relay.ai_plan_holds:org_default', 0))`,
      );
      const racing = Promise.all([runLease(first, holding, opts), runLease(second, holding, opts)]);
      for (let i = 0; i < 200 && both < 2; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        const waiting = await db.pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_locks
            WHERE locktype = 'advisory' AND NOT granted
              AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
        );
        both = waiting.rows[0]?.n ?? 0;
      }
      await gate.query(
        `SELECT pg_advisory_unlock(hashtextextended('relay.ai_plan_holds:org_default', 0))`,
      );
      await racing;
    } finally {
      gate.release();
    }
    expect(both).toBe(2);
    const outcomes = [await state(a), await state(b)].map(
      (x) => x.run?.error?.code ?? x.run?.status,
    );
    expect(outcomes.sort()).toEqual(['plan_limit_reached', 'succeeded']);
    expect(fake.calls).toHaveLength(1);
    expect((await db.pool.query('SELECT 1 FROM ai_budget_holds')).rowCount).toBe(0);
  });

  it("REQ-752: a crashed attempt's hold counts until it expires, and the reclaimed attempt holds again without counting it twice", async () => {
    await planLimit(1_000_000_000);
    const runId = await trigger(definition());
    const crashing: AiProvider = {
      complete: () => Promise.reject(new Error('worker killed mid-call')),
    };
    await expect(runOnce(runId, crashing, { multi: true })).rejects.toThrow(
      'worker killed mid-call',
    );
    const left = await db.pool.query<{ hold_micros: string }>(
      'SELECT hold_micros FROM ai_budget_holds WHERE run_id = $1',
      [runId],
    );
    expect(left.rows).toHaveLength(1);
    const price = Number(left.rows[0]?.hold_micros);
    // Room for one hold: while the crashed one is live, another step in the org doesn't fit.
    await planLimit(price);
    const other = await trigger(definition(), 'ws_sibling');
    await runOnce(other, new FakeAiProvider({ mode: 'canned' }), { multi: true });
    expect((await state(other)).run?.error?.code).toBe('plan_limit_reached');
    // Lease and hold run out together (the hold's TTL is the lease's), and the run is reclaimed.
    await db.pool.query(
      `UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE run_id = $1`,
      [runId],
    );
    await db.pool.query(
      `UPDATE ai_budget_holds SET expires_at = now() - interval '1 second' WHERE run_id = $1`,
      [runId],
    );
    const fake = new FakeAiProvider({ mode: 'canned' });
    let during: { plan_hold: boolean; live: boolean }[] = [];
    await runOnce(
      runId,
      {
        complete: async (req, signal) => {
          during = await liveHolds(runId);
          return fake.complete(req, signal);
        },
      },
      { multi: true },
    );
    // One live plan hold in place of the crashed one, which a limit of one hold still admits.
    expect(during).toEqual([{ plan_hold: true, live: true }]);
    const s = await state(runId);
    expect(s.run?.status).toBe('succeeded');
    expect(s.holds).toBe(0);
    expect(s.booked).toBe(1);
  });

  it('REQ-752: the plan hold is dropped when the attempt fails and when a cancel lands mid-call, not only on success', async () => {
    await planLimit(1_000_000_000);
    const failing = await trigger(definition());
    const malformed = new FakeAiProvider({ mode: 'malformed' });
    let heldWhileFailing: { plan_hold: boolean; live: boolean }[] = [];
    await runOnce(
      failing,
      {
        complete: async (req, signal) => {
          heldWhileFailing = await liveHolds(failing);
          return malformed.complete(req, signal);
        },
      },
      { multi: true },
    );
    expect(heldWhileFailing).toEqual([{ plan_hold: true, live: true }]);
    const f = await state(failing);
    expect(f.run?.status).toBe('failed');
    expect(f.run?.error?.code).not.toBe('plan_limit_reached');
    expect(f.holds).toBe(0);

    const cancelled = await trigger(definition());
    const fake = new FakeAiProvider({ mode: 'canned' });
    let heldWhileCancelling: { plan_hold: boolean; live: boolean }[] = [];
    await runOnce(
      cancelled,
      {
        complete: async (req, signal) => {
          heldWhileCancelling = await liveHolds(cancelled);
          const res = await fake.complete(req, signal);
          await db.pool.query('UPDATE runs SET cancel_requested_at = now() WHERE id = $1', [
            cancelled,
          ]);
          return res;
        },
      },
      { multi: true },
    );
    expect(heldWhileCancelling).toEqual([{ plan_hold: true, live: true }]);
    const c = await state(cancelled);
    expect(c.run?.status).toBe('cancelled');
    expect(c.holds).toBe(0);
  });

  it('REQ-752: a tenant-mock step and a tenant-key step take no plan hold and are not refused, even at a spent limit', async () => {
    await planLimit(0);
    const mock = new FakeAiProvider({ mode: 'canned' });
    const unused = new FakeAiProvider({ mode: 'canned' });
    let heldOnMock: unknown[] = [];
    const runId = await trigger(definition());
    await runOnce(runId, unused, {
      multi: true,
      key: {
        kind: 'mock',
        provider: {
          complete: async (req, signal) => {
            heldOnMock = await liveHolds(runId);
            return mock.complete(req, signal);
          },
        },
      },
    });
    expect(heldOnMock).toEqual([]);
    expect(mock.calls).toHaveLength(1);
    expect(unused.calls).toHaveLength(0);
    const m = await state(runId);
    expect(m.run?.status).toBe('succeeded');
    expect(m.booked).toBe(0);

    // On the workspace's own key, with its budgets on: the budget hold is taken, the plan's isn't.
    await db.pool.query(
      `INSERT INTO ai_budgets (workspace_id, scope, workflow_id, limit_micros)
       VALUES ('ws_default', 'workspace', '', 1000000000)`,
    );
    const routed = await trigger(definition({ ai_routes: { classify: 'own-route' } }));
    await runOnce(routed, new FakeAiProvider({ mode: 'canned' }), { multi: true, budgets: true });
    const r = await state(routed);
    // This worker can't open run keys, so the step waits to retry; the plan refused nothing.
    expect(r.steps[0]?.error).toMatchObject({ code: 'secret_unavailable' });
    expect(r.run?.error?.code).not.toBe('plan_limit_reached');
    expect((await liveHolds(routed)).filter((h) => h.plan_hold)).toEqual([]);
  });

  it("REQ-752: the org's own-key spend and budget-only holds don't count against the plan", async () => {
    const price = await holdPrice();
    await planLimit(price);
    await booked('ws_sibling', 5_000_000, 'now()', false);
    await db.pool.query(
      `INSERT INTO ai_budget_holds (run_id, step_seq, attempt, workspace_id, workflow_id, hold_micros, expires_at)
       VALUES ('run_own_key', 1, 1, 'ws_sibling', 'wf_x', 999000, now() + interval '1 minute')`,
    );
    const runId = await trigger(definition());
    await runOnce(runId, new FakeAiProvider({ mode: 'canned' }), { multi: true });
    expect((await state(runId)).run?.status).toBe('succeeded');
    // Its booked call is the operator's, so now the limit is spent for the next one.
    const next = await trigger(definition());
    await runOnce(next, new FakeAiProvider({ mode: 'canned' }), { multi: true });
    expect((await state(next)).run?.error?.code).toBe('plan_limit_reached');
  });

  it("REQ-752: relay_plan_ai_spend answers only for the transaction's own workspace", async () => {
    await planLimit(1_000);
    const ask = async (setting: string | null, workspaceId: string) => {
      const client = await workerPool.connect();
      try {
        await client.query('BEGIN');
        if (setting !== null) {
          await client.query(`SELECT set_config('relay.workspace_id', $1, true)`, [setting]);
        }
        const res = await client.query<{ plan_limit: string }>(
          `SELECT plan_limit::text FROM relay_plan_ai_spend($1, 'run_x', 1, 1)`,
          [workspaceId],
        );
        return res.rows;
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    };
    expect(await ask('ws_default', 'ws_default')).toEqual([{ plan_limit: '1000' }]);
    // Another org's workspace, a sibling of the same org, and no workspace set are all refused.
    for (const [setting, asked] of [
      ['ws_default', 'ws_other'],
      ['ws_default', 'ws_sibling'],
      [null, 'ws_default'],
      ['*', 'ws_default'],
    ] as const) {
      await expect(ask(setting, asked), `${String(setting)} asking ${asked}`).rejects.toMatchObject(
        {
          code: '42501',
        },
      );
    }
  });
});
