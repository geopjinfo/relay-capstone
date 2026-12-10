import { randomUUID } from 'node:crypto';
import { Kysely, PostgresDialect, sql } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPool, createRepositories, type ClaimFilter, type Database } from '@relay/db';
import { insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-780 part two (D-2265, D-2266): in multi mode every claim passes over a suspended org's
// jobs, which stay as they are until the suspension is lifted; single mode claims as before.
let db: TestDatabase;
let pool: pg.Pool;
let kdb: Kysely<Database>;
const wfs = new Map<string, string>();
const MULTI: ClaimFilter = { skipSuspendedOrgs: true };
const ORGS = ['a', 'b', 'c'] as const;
type Org = (typeof ORGS)[number];

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 4,
      applicationName: 'relay-worker:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  kdb = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
  for (const org of ORGS) {
    await db.pool.query(`INSERT INTO organizations (id, name) VALUES ($1, $1)`, [`org_sc_${org}`]);
    await db.pool.query(`INSERT INTO workspaces (id, org_id, name) VALUES ($1, $2, $1)`, [
      `ws_sc_${org}`,
      `org_sc_${org}`,
    ]);
    wfs.set(org, await insertWorkflow(db.pool, { workspaceId: `ws_sc_${org}` }));
  }
});
afterAll(async () => {
  await kdb.destroy();
  await db.drop();
});
beforeEach(async () => {
  await db.pool.query(`UPDATE org_claim_marks SET served_at = '-infinity'`);
  await db.pool.query('DELETE FROM org_suspensions');
  await db.pool.query('DELETE FROM jobs');
  await db.pool.query('DELETE FROM runs');
});

/** A queued run of `org` whose job was due `agoMs` ago. */
async function queue(org: Org, agoMs: number): Promise<string> {
  const id = `run_${randomUUID()}`;
  await db.pool.query(
    `WITH r AS (
       INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input, trace_id,
                         workspace_id)
       SELECT $1, w.id, w.definition, 'queued', 'manual', '{}', 'trace', $3 FROM workflows w
        WHERE w.id = $2
       RETURNING id)
     INSERT INTO jobs (run_id, state, run_at, workspace_id)
     SELECT id, 'ready', now() - $4 * interval '1 millisecond', $3 FROM r`,
    [id, wfs.get(org), `ws_sc_${org}`, agoMs],
  );
  return id;
}

const suspend = (org: Org) =>
  db.pool.query(
    `INSERT INTO org_suspensions (org_id, reason, suspended_by) VALUES ($1, 'abuse', 'usr_op')`,
    [`org_sc_${org}`],
  );
const unsuspend = (org: Org) =>
  db.pool.query('DELETE FROM org_suspensions WHERE org_id = $1', [`org_sc_${org}`]);

type Claim = 'claimFair' | 'claimNext' | 'claimKeyed' | 'claimBatch';

/** One claim as the worker role makes it; returns the run ids it leased. */
async function claim(kind: Claim, filter?: ClaimFilter): Promise<string[]> {
  return kdb.transaction().execute(async (trx) => {
    await sql`SET LOCAL ROLE relay_worker`.execute(trx);
    // The claims run across workspaces (REQ-714); scoped, 0178's worker policies hide every job.
    await sql`SELECT set_config('relay.workspace_id', '*', true)`.execute(trx);
    const jobs = createRepositories(trx).jobs;
    const f = filter === undefined ? [] : ([filter] as const);
    if (kind === 'claimBatch') {
      return (await jobs.claimBatch('w-sc', 30_000, 4, [], ...f)).map((c) => c.lease.runId);
    }
    const c =
      kind === 'claimFair'
        ? await jobs.claimFair('w-sc', 30_000, null, [], ...f)
        : kind === 'claimNext'
          ? await jobs.claimNext('w-sc', 30_000, [], ...f)
          : await jobs.claimKeyed('w-sc', 30_000, [], ...f);
    return c === null || c.kind !== 'claimed' ? [] : [c.lease.runId];
  });
}

async function jobOf(runId: string) {
  const { rows } = await db.pool.query<{
    state: string;
    claims: number;
    lease_version: string;
    lease_owner: string | null;
    status: string;
  }>(
    `SELECT j.state, j.claims, j.lease_version, j.lease_owner, r.status
       FROM jobs j JOIN runs r ON r.id = j.run_id WHERE j.run_id = $1`,
    [runId],
  );
  return rows[0];
}

/** Claims and finishes, as a one-slot worker does, `n` times; returns the orgs served. */
async function serve(n: number): Promise<string[]> {
  const orgs: string[] = [];
  for (let i = 0; i < n; i++) {
    const [runId] = await claim('claimFair', MULTI);
    const { rows } = await db.pool.query<{ workspace_id: string }>(
      `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL
        WHERE run_id = $1 RETURNING workspace_id`,
      [runId],
    );
    orgs.push(rows[0]?.workspace_id ?? 'none');
  }
  return orgs;
}

describe('claim with suspended orgs', () => {
  it.each(['claimFair', 'claimNext', 'claimKeyed', 'claimBatch'] as const)(
    "REQ-780: in multi mode %s passes over a suspended org's job, untouched, and takes another org's",
    async (kind) => {
      const held = await queue('a', 60_000);
      const other = await queue('b', 1_000);
      await suspend('a');
      expect(await claim(kind, MULTI)).toEqual([other]);
      expect(await claim(kind, MULTI)).toEqual([]);
      expect(await jobOf(held)).toEqual({
        state: 'ready',
        claims: 0,
        lease_version: '0',
        lease_owner: null,
        status: 'queued',
      });
    },
  );

  it.each(['claimFair', 'claimNext', 'claimKeyed', 'claimBatch'] as const)(
    'REQ-780: lifting the suspension lets %s take the held job at once',
    async (kind) => {
      const held = await queue('a', 60_000);
      await suspend('a');
      expect(await claim(kind, MULTI)).toEqual([]);
      await unsuspend('a');
      expect(await claim(kind, MULTI)).toEqual([held]);
      expect(await jobOf(held)).toMatchObject({ state: 'leased', claims: 1, status: 'running' });
    },
  );

  it.each(['claimFair', 'claimNext', 'claimKeyed', 'claimBatch'] as const)(
    'REQ-780: single mode (no filter) %s claims as before, a suspension row notwithstanding',
    async (kind) => {
      const oldest = await queue('a', 60_000);
      const next = await queue('a', 30_000);
      await suspend('a');
      expect(await claim(kind)).toEqual([oldest, next].slice(0, kind === 'claimBatch' ? 2 : 1));
      if (kind !== 'claimBatch') {
        expect(await claim(kind, { skipSuspendedOrgs: false })).toEqual([next]);
      }
    },
  );

  it("REQ-780: a suspended org's expired lease is not reclaimed until the suspension is lifted", async () => {
    const lost = await queue('a', 60_000);
    await db.pool.query(
      `UPDATE jobs SET state = 'leased', lease_owner = 'w-dead', lease_version = 1, claims = 1,
              lease_expires_at = now() - interval '1 second' WHERE run_id = $1`,
      [lost],
    );
    await suspend('a');
    for (const kind of ['claimFair', 'claimNext', 'claimKeyed', 'claimBatch'] as const) {
      expect(await claim(kind, MULTI)).toEqual([]);
    }
    expect(await jobOf(lost)).toMatchObject({
      state: 'leased',
      claims: 1,
      lease_owner: 'w-dead',
      lease_version: '1',
    });
    await unsuspend('a');
    expect(await claim('claimFair', MULTI)).toEqual([lost]);
    expect(await jobOf(lost)).toMatchObject({ claims: 2, lease_owner: 'w-sc' });
  });

  it('REQ-780: a lease taken before the suspension still beats and finishes', async () => {
    const runId = await queue('a', 1_000);
    const lease = await kdb.transaction().execute(async (trx) => {
      const c = await createRepositories(trx).jobs.claimFair('w-sc', 30_000, null, [], MULTI);
      if (c === null) throw new Error('nothing claimed');
      return c.lease;
    });
    await suspend('a');
    await kdb.transaction().execute(async (trx) => {
      await createRepositories(trx).jobs.heartbeat(lease);
      await createRepositories(trx).jobs.finish(lease);
    });
    expect(await jobOf(runId)).toMatchObject({ state: 'done' });
  });

  it('REQ-780: fairness among the other orgs is unchanged by a suspended org with the oldest backlog', async () => {
    for (let i = 0; i < 5; i++) await queue('a', 120_000 + i);
    for (let i = 0; i < 4; i++) await queue('b', 60_000 + i);
    await queue('c', 1_000);
    await queue('c', 500);
    await suspend('a');
    expect(await serve(5)).toEqual(['ws_sc_b', 'ws_sc_c', 'ws_sc_b', 'ws_sc_c', 'ws_sc_b']);
    const { rows } = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM jobs WHERE workspace_id = 'ws_sc_a' AND state = 'ready'
          AND claims = 0`,
    );
    expect(rows).toEqual([{ n: 5 }]);
  });

  it('REQ-780: a claimer passing over a suspended org does not wait on a job another claimer holds', async () => {
    const first = await queue('b', 60_000);
    const second = await queue('b', 59_000);
    await queue('a', 120_000);
    await suspend('a');
    const holder = await pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM jobs WHERE run_id = $1 FOR UPDATE', [first]);
      const taken = await kdb.transaction().execute(async (trx) => {
        await sql`SET LOCAL ROLE relay_worker`.execute(trx);
        // The claims run across workspaces (REQ-714); scoped, 0178's worker policies hide every job.
        await sql`SELECT set_config('relay.workspace_id', '*', true)`.execute(trx);
        await sql`SET LOCAL lock_timeout = '200ms'`.execute(trx);
        const c = await createRepositories(trx).jobs.claimFair('w-sc', 30_000, null, [], MULTI);
        return c?.lease.runId;
      });
      expect(taken).toBe(second);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });

  it('REQ-780: only the worker may list suspended org ids, through a definer function with a pinned path', async () => {
    await suspend('b');
    await suspend('a');
    const res = await db.pool.query<{ role: string; ok: boolean }>(
      `SELECT r AS role, has_function_privilege(r, 'relay_suspended_org_ids()', 'EXECUTE') AS ok
         FROM unnest(ARRAY['relay_api', 'relay_worker', 'relay_purge', 'public']) r ORDER BY 1`,
    );
    for (const row of res.rows) expect(row.ok, row.role).toBe(row.role === 'relay_worker');
    const fn = await db.pool.query<{ definer: boolean; config: string[] | null }>(
      `SELECT prosecdef AS definer, proconfig AS config FROM pg_proc
        WHERE oid = 'relay_suspended_org_ids()'::regprocedure`,
    );
    expect(fn.rows[0]?.definer).toBe(true);
    expect(fn.rows[0]?.config?.some((c) => c.startsWith('search_path=pg_catalog'))).toBe(true);
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_worker');
      expect((await client.query('SELECT relay_suspended_org_ids() AS ids')).rows).toEqual([
        { ids: ['org_sc_a', 'org_sc_b'] },
      ]);
      await client.query('ROLLBACK');
      await unsuspend('a');
      await unsuspend('b');
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_worker');
      expect((await client.query('SELECT relay_suspended_org_ids() AS ids')).rows).toEqual([
        { ids: [] },
      ]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
