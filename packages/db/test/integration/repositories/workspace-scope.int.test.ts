import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseDefinition } from '@relay/engine';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import { insertQueuedRun, insertWorkflow, newRunId } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let pool: pg.Pool;
let scoped: UnitOfWork<Repositories>;
let unscoped: UnitOfWork<Repositories>;
let otherWf = '';
let otherRun = '';
let homeWf = '';
const OTHER_APPROVAL = 'apr_other00001';

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 4,
      applicationName: 'relay-api:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  scoped = createUnitOfWork(createDb(pool), (ex) => createRepositories(ex, DEFAULT_SCOPE));
  unscoped = createUnitOfWork(createDb(pool), createRepositories);
  await db.pool.query(
    `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_other', $1, 'Other')`,
    [DEFAULT_ORG_ID],
  );
  homeWf = await insertWorkflow(db.pool);
  otherWf = await insertWorkflow(db.pool);
  otherRun = await insertQueuedRun(db.pool, { workflowId: otherWf });
  // Moving the workflow carries its run and job with it (ON UPDATE CASCADE).
  await db.pool.query(`UPDATE workflows SET workspace_id = 'ws_other' WHERE id = $1`, [otherWf]);
  await db.pool.query(
    `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, workspace_id)
     VALUES ($1, 1, 'gate', 'approval', 'waiting', 'ws_other')`,
    [otherRun],
  );
  await db.pool.query(
    `INSERT INTO approvals (id, run_id, node_id, step_seq, message, workspace_id)
     VALUES ($1, $2, 'gate', 1, 'm', 'ws_other')`,
    [OTHER_APPROVAL, otherRun],
  );
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

async function definitionOf(id: string) {
  const res = await db.pool.query<{ definition: unknown }>(
    'SELECT definition FROM workflows WHERE id = $1',
    [id],
  );
  const parsed = parseDefinition(res.rows[0]?.definition);
  if (!parsed.ok) throw new Error(`workflow ${id} does not parse`);
  return parsed.definition;
}

describe('workspace-scoped repositories', () => {
  it('REQ-210: moving a workflow moved its run and job with it', async () => {
    const res = await db.pool.query<{ t: string; ws: string }>(
      `SELECT 'run' AS t, workspace_id AS ws FROM runs WHERE id = $1
       UNION ALL SELECT 'job', workspace_id FROM jobs WHERE run_id = $1 ORDER BY 1`,
      [otherRun],
    );
    expect(res.rows).toEqual([
      { t: 'job', ws: 'ws_other' },
      { t: 'run', ws: 'ws_other' },
    ]);
  });

  it("REQ-210: a scoped workflow repository can't see or change another workspace's workflow", async () => {
    const def = await definitionOf(otherWf);
    const out = await scoped.transaction(async (r) => ({
      ok: true as const,
      get: await r.workflows.get(otherWf),
      forUpdate: await r.workflows.getForUpdate(otherWf),
      listed: (await r.workflows.list()).map((w) => w.id),
      update: (await r.workflows.update(otherWf, def)).kind,
      publish: (await r.workflows.publish(otherWf, def)).kind,
    }));
    expect(out.get).toBeNull();
    expect(out.forUpdate).toBeNull();
    expect(out.listed).toContain(homeWf);
    expect(out.listed).not.toContain(otherWf);
    expect(out.update).toBe('not_found');
    expect(out.publish).toBe('not_found');
    const still = await db.pool.query<{ status: string; ws: string }>(
      'SELECT status, workspace_id AS ws FROM workflows WHERE id = $1',
      [otherWf],
    );
    expect(still.rows[0]).toEqual({ status: 'published', ws: 'ws_other' });
  });

  it('REQ-210: a workflow created through the scoped repository lands in its workspace', async () => {
    const def = { ...(await definitionOf(homeWf)), id: 'wf_scoped_new' };
    const out = await scoped.transaction(async (r) => ({
      ok: true as const,
      kind: (await r.workflows.create(def)).kind,
    }));
    expect(out.kind).toBe('created');
    const res = await db.pool.query<{ ws: string }>(
      'SELECT workspace_id AS ws FROM workflows WHERE id = $1',
      [def.id],
    );
    expect(res.rows[0]?.ws).toBe(DEFAULT_WORKSPACE_ID);
  });

  it("REQ-210: a scoped run repository can't start, read, list or cancel another workspace's run", async () => {
    const snapshot = await definitionOf(otherWf);
    const out = await scoped.transaction(async (r) => ({
      ok: true as const,
      start: (
        await r.runs.createQueued({
          runId: newRunId(),
          workflowId: otherWf,
          snapshot,
          triggerType: 'manual',
          input: {},
          traceId: 'a'.repeat(32),
          traceParent: null,
        })
      ).kind,
      load: await r.runs.load(otherRun),
      listed: (await r.runs.listPage({ limit: 100 })).runs.map((x) => x.id),
      cancel: await r.runs.requestCancel(otherRun),
      ended: await r.runs.cancelUnleased(otherRun, { code: 'x', message: 'x' }),
    }));
    expect(out.start).toBe('not_published');
    expect(out.load).toBeNull();
    expect(out.listed).not.toContain(otherRun);
    expect(out.cancel).toBe('not_found');
    expect(out.ended).toBe(false);
    const run = await db.pool.query<{ status: string; cancel: Date | null }>(
      'SELECT status, cancel_requested_at AS cancel FROM runs WHERE id = $1',
      [otherRun],
    );
    expect(run.rows[0]).toEqual({ status: 'queued', cancel: null });
  });

  it("REQ-210: a run started through the scoped repository is in its workflow's workspace", async () => {
    const snapshot = await definitionOf(homeWf);
    const runId = newRunId();
    const out = await scoped.transaction(async (r) => ({
      ok: true as const,
      kind: (
        await r.runs.createQueued({
          runId,
          workflowId: homeWf,
          snapshot,
          triggerType: 'manual',
          input: {},
          traceId: 'b'.repeat(32),
          traceParent: null,
        })
      ).kind,
    }));
    expect(out.kind).toBe('created');
    const res = await db.pool.query<{ ws: string }>(
      'SELECT workspace_id AS ws FROM runs WHERE id = $1',
      [runId],
    );
    expect(res.rows[0]?.ws).toBe(DEFAULT_WORKSPACE_ID);
  });

  it("REQ-210: a scoped approval repository can't see or decide another workspace's approval", async () => {
    const out = await scoped.transaction(async (r) => ({
      ok: true as const,
      get: await r.approvals.get(OTHER_APPROVAL),
      listed: (await r.approvals.list('pending')).map((a) => a.id),
      pending: await r.approvals.countPending(),
      forRun: await r.approvals.listForRun(otherRun),
      runId: await r.approvals.findRunId(OTHER_APPROVAL),
      decide: await r.approvals.decidePending(OTHER_APPROVAL, 'approved', 'someone'),
      closed: await r.approvals.closePending(otherRun),
    }));
    expect(out).toEqual({
      ok: true,
      get: null,
      listed: [],
      pending: 0,
      forRun: [],
      runId: null,
      decide: { kind: 'not_pending', exists: false },
      closed: 0,
    });
    const res = await db.pool.query<{ status: string }>(
      'SELECT status FROM approvals WHERE id = $1',
      [OTHER_APPROVAL],
    );
    expect(res.rows[0]?.status).toBe('pending');
  });

  it("REQ-210: the worker's unscoped repositories see every workspace, since it drains one queue", async () => {
    const out = await unscoped.transaction(async (r) => ({
      ok: true as const,
      run: (await r.runs.load(otherRun))?.id ?? null,
      approval: (await r.approvals.get(OTHER_APPROVAL))?.id ?? null,
      workflow: (await r.workflows.get(otherWf))?.id ?? null,
    }));
    expect(out).toEqual({ ok: true, run: otherRun, approval: OTHER_APPROVAL, workflow: otherWf });
  });
});
