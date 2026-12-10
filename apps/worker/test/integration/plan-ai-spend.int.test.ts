import { randomBytes } from 'node:crypto';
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
  type Lease,
  type WorkflowDefinition,
} from '@relay/engine';
import { newRunId, readJob } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import type { RunHandlerContext } from '../../src/services/run-handler.js';
import { createLeaseService, type LeaseService } from '../../src/services/lease-service.js';
import { createStepService } from '../../src/services/step-service.js';
import type { AiBudgetHolds } from '../../src/services/budget-hold.js';

// REQ-752 part three (D-2239): in multi mode an unrouted AI step spends the operator's key, so
// it holds its most expensive outcome against the org plan's AI spend limit before it calls the
// model. The step service runs as a relay_worker login, so the definer function's grant is proven.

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

function uowFor(url: string): UnitOfWork<Repositories> {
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
  return createUnitOfWork(createDb(p), createRepositories);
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
  owner = uowFor(db.url);
  worker = uowFor(urlAs(WORKER_LOGIN));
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

/** A booked call in another run, as an earlier step this month left it. */
const booked = (workspaceId: string, micros: number, at = 'now()') =>
  db.pool.query(
    `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
       node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
       cost_source, created_at)
     VALUES ($1, 'wf_x', $2, 1, 1, 1, 'n', 'm', 'm', 1, 1, $3, 'provider', ${at})`,
    [workspaceId, newRunId(), micros],
  );

async function trigger(def: WorkflowDefinition): Promise<string> {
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

async function claim(runId: string): Promise<Lease> {
  const lease = await leases.claim();
  if (lease?.runId !== runId) throw new Error('claimed the wrong run');
  return lease;
}

/** `multi` builds the step service as a multi-mode worker with a real key does; else single's. */
async function runOnce(
  runId: string,
  provider: AiProvider,
  opts: { multi: boolean; budgets?: boolean },
): Promise<void> {
  const svc = createStepService({
    uow: worker,
    catalog,
    stepCeiling: 1_000,
    costLedger: true,
    retry: retryPolicy({ httpMaxRetries: 2, retryBaseMs: 2_000, retryCapMs: 30_000 }),
    random: () => 0.5,
    executors: {
      ai: aiExecutor({ provider, model: HOLDS.model, maxTokens: 512, timeoutMs: 15_000 }),
    },
    ...(opts.multi ? { planAiSpend: HOLDS } : {}),
    ...(opts.budgets === true ? { aiBudgets: HOLDS } : {}),
  });
  await svc.runHandler(await claim(runId), ctx());
}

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
      `INSERT INTO ai_budget_holds (run_id, step_seq, attempt, workspace_id, workflow_id, hold_micros, expires_at)
       VALUES ('run_live_sibling', 1, 1, 'ws_sibling', 'wf_x', 999000, now() + interval '1 minute'),
              ('run_gone_sibling', 1, 1, 'ws_sibling', 'wf_x', 999000, now() - interval '1 second'),
              ('run_live_other', 1, 1, 'ws_other', 'wf_x', 999000, now() + interval '1 minute')`,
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

  it('REQ-752: a stored limit that is not a whole number fails the attempt rather than counting as unlimited', async () => {
    await planLimit('lots');
    const provider = new FakeAiProvider({ mode: 'canned' });
    const runId = await trigger(definition());
    await expect(runOnce(runId, provider, { multi: true })).rejects.toThrow(
      /unreadable ai_spend_micros_per_month/,
    );
    expect(provider.calls).toHaveLength(0);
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
});
