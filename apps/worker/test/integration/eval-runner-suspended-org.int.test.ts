import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb, createEvalWorkRepository, createPool, type EvalWorkRepository } from '@relay/db';
import { loadCatalog, type AiProvider } from '@relay/engine';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { createEvalRunner, type EvalRunnerDeps } from '../../src/services/eval-runner.js';

// REQ-780 (D-2268): in multi mode the eval claim passes over a suspended org's runs, as the job
// claims do (D-2265). A queued run stays queued and an expired lease stays expired, no case is
// sent to a model, and lifting the suspension lets the next claim take the run. Single mode
// claims as before. Runs as the relay_worker role, so the function's grant is proven too.

const suffix = randomBytes(4).toString('hex');
const WORKER_LOGIN = `relay_worker_evs_${suffix}`;
const PASSWORD = randomBytes(12).toString('hex');
const log = pino({ level: 'silent' });
const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const ORGS = ['a', 'b'] as const;
type Org = (typeof ORGS)[number];
const CASES = [{ id: 'c0', input: { subject: 'ticket 0' }, expected: { category: 'billing' } }];

let db: TestDatabase;
let workerPool: pg.Pool;
let repo: EvalWorkRepository;
let modelCalls = 0;

const provider: AiProvider = {
  complete: () => {
    modelCalls += 1;
    return Promise.resolve({
      text: JSON.stringify({ category: 'billing' }),
      model: 'alpha-small',
      usage: { prompt: 10, completion: 2 },
      finishReason: 'stop',
    });
  },
};

function deps(owner: string, multi: boolean): EvalRunnerDeps {
  return {
    repo,
    provider,
    ai: { model: 'alpha-small', maxTokens: 256, timeoutMs: 5_000, allowed: null },
    spec: catalog.node('ai'),
    owner,
    leaseSeconds: 30,
    heartbeatMs: 10_000,
    shutdown: new AbortController().signal,
    log,
    ...(multi ? { skipSuspendedOrgs: true } : {}),
  };
}

async function queueRun(org: Org): Promise<string> {
  const id = `evr_${randomUUID()}`;
  await db.pool.query(
    `INSERT INTO eval_runs (id, workspace_id, suite_name, suite_version, model, cases_total)
     VALUES ($1, $2, 'triage', 1, NULL, 1)`,
    [id, `ws_evs_${org}`],
  );
  return id;
}

async function runRow(id: string) {
  const res = await db.pool.query<{
    state: string;
    lease_owner: string | null;
    started_at: Date | null;
  }>('SELECT state, lease_owner, started_at FROM eval_runs WHERE id = $1', [id]);
  return res.rows[0];
}

const suspend = (org: Org) =>
  db.pool.query(
    `INSERT INTO org_suspensions (org_id, reason, suspended_by) VALUES ($1, 'abuse', 'usr_op')`,
    [`org_evs_${org}`],
  );
const unsuspend = (org: Org) =>
  db.pool.query('DELETE FROM org_suspensions WHERE org_id = $1', [`org_evs_${org}`]);

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(
    `CREATE ROLE ${WORKER_LOGIN} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_worker`,
  );
  const url = new URL(db.url);
  url.username = WORKER_LOGIN;
  url.password = PASSWORD;
  workerPool = createPool(
    {
      connectionString: url.toString(),
      max: 4,
      applicationName: 'relay-worker:evals',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  repo = createEvalWorkRepository(createDb(workerPool), '*');
  for (const org of ORGS) {
    await db.pool.query(`INSERT INTO organizations (id, name) VALUES ($1, $1)`, [`org_evs_${org}`]);
    await db.pool.query(`INSERT INTO workspaces (id, org_id, name) VALUES ($1, $2, $1)`, [
      `ws_evs_${org}`,
      `org_evs_${org}`,
    ]);
    await db.pool.query(
      `INSERT INTO eval_suites (workspace_id, name, version, prompt, output_schema, model, cases)
       VALUES ($1, 'triage', 1, 'Classify: {{trigger.body.subject}}', $2, NULL, $3)`,
      [
        `ws_evs_${org}`,
        JSON.stringify({ type: 'object', properties: { category: { type: 'string' } } }),
        JSON.stringify(CASES),
      ],
    );
  }
});
afterAll(async () => {
  await workerPool.end();
  await db.drop();
});
beforeEach(async () => {
  modelCalls = 0;
  await db.pool.query('DELETE FROM org_suspensions');
  await db.pool.query('DELETE FROM eval_runs');
});

describe('eval runs of a suspended org', () => {
  it("REQ-780: in multi mode the eval runner passes over a suspended org's queued run, untouched, and works another org's", async () => {
    const held = await queueRun('a');
    const other = await queueRun('b');
    await suspend('a');
    expect(await createEvalRunner(deps('worker-a', true)).pass()).toBe(1);
    expect(await runRow(other)).toMatchObject({ state: 'succeeded' });
    expect(modelCalls).toBe(1);
    expect(await createEvalRunner(deps('worker-a', true)).pass()).toBe(0);
    expect(await runRow(held)).toEqual({ state: 'queued', lease_owner: null, started_at: null });
    expect(modelCalls).toBe(1);

    await unsuspend('a');
    expect(await createEvalRunner(deps('worker-a', true)).pass()).toBe(1);
    expect(await runRow(held)).toMatchObject({ state: 'succeeded' });
  });

  it("REQ-780: in multi mode a suspended org's expired eval lease is left as it is until the suspension is lifted", async () => {
    const lost = await queueRun('a');
    await db.pool.query(
      `UPDATE eval_runs SET state = 'running', started_at = now(), lease_owner = 'w-dead',
              lease_expires_at = now() - interval '1 second' WHERE id = $1`,
      [lost],
    );
    await suspend('a');
    expect(await repo.claim('worker-b', 30, { routes: true, skipSuspendedOrgs: true })).toBeNull();
    expect(await runRow(lost)).toMatchObject({ state: 'running', lease_owner: 'w-dead' });
    await unsuspend('a');
    const next = await repo.claim('worker-b', 30, { routes: true, skipSuspendedOrgs: true });
    expect(next?.id).toBe(lost);
    expect(await runRow(lost)).toMatchObject({ state: 'running', lease_owner: 'worker-b' });
  });

  it('REQ-780: an eval lease taken before the suspension keeps beating and the run finishes', async () => {
    const id = await queueRun('a');
    const claimed = await repo.claim('worker-a', 30, { routes: true, skipSuspendedOrgs: true });
    expect(claimed?.id).toBe(id);
    await suspend('a');
    expect(await repo.heartbeat(id, 'worker-a', 30)).toBe(true);
    expect(await repo.finish(id, 'worker-a', { state: 'succeeded' })).toBe(true);
    expect(await runRow(id)).toMatchObject({ state: 'succeeded', lease_owner: null });
  });

  it("REQ-780: single mode (no filter) claims a suspended org's eval run as before", async () => {
    const id = await queueRun('a');
    await suspend('a');
    expect(await createEvalRunner(deps('worker-a', false)).pass()).toBe(1);
    expect(await runRow(id)).toMatchObject({ state: 'succeeded' });
    expect(modelCalls).toBe(1);
  });

  it('REQ-780: only the worker may list suspended workspace ids, through a definer function with a pinned path', async () => {
    await suspend('b');
    const res = await db.pool.query<{ role: string; ok: boolean }>(
      `SELECT r AS role,
              has_function_privilege(r, 'relay_suspended_workspace_ids()', 'EXECUTE') AS ok
         FROM unnest(ARRAY['relay_api', 'relay_worker', 'relay_purge', 'public']) r ORDER BY 1`,
    );
    for (const row of res.rows) expect(row.ok, row.role).toBe(row.role === 'relay_worker');
    const fn = await db.pool.query<{ definer: boolean; config: string[] | null }>(
      `SELECT prosecdef AS definer, proconfig AS config FROM pg_proc
        WHERE oid = 'relay_suspended_workspace_ids()'::regprocedure`,
    );
    expect(fn.rows[0]?.definer).toBe(true);
    expect(fn.rows[0]?.config?.some((c) => c.startsWith('search_path=pg_catalog'))).toBe(true);
    const client = await workerPool.connect();
    try {
      expect((await client.query('SELECT relay_suspended_workspace_ids() AS ids')).rows).toEqual([
        { ids: ['ws_evs_b'] },
      ]);
      await unsuspend('b');
      expect((await client.query('SELECT relay_suspended_workspace_ids() AS ids')).rows).toEqual([
        { ids: [] },
      ]);
    } finally {
      client.release();
    }
  });
});
