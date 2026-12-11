import { randomUUID } from 'node:crypto';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { readdir } from 'node:fs/promises';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPool, createRepositories, migrate, type Database } from '@relay/db';
import { insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-742 (D-2014): the fair claim serves the org with the fewest live leases, then the one
// served longest ago, and keeps claimNext's SKIP LOCKED, expiry-first and eligibility rules.
let db: TestDatabase;
let pool: pg.Pool;
let kdb: Kysely<Database>;
const wfs = new Map<string, string>();
class RolledBack extends Error {}

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 6,
      applicationName: 'relay-worker:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  kdb = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
  for (const org of ['a', 'b', 'c']) {
    await db.pool.query(`INSERT INTO organizations (id, name) VALUES ($1, $1)`, [`org_fc_${org}`]);
    await db.pool.query(`INSERT INTO workspaces (id, org_id, name) VALUES ($1, $2, $1)`, [
      `ws_fc_${org}`,
      `org_fc_${org}`,
    ]);
    wfs.set(org, await insertWorkflow(db.pool, { workspaceId: `ws_fc_${org}` }));
  }
});
afterAll(async () => {
  await kdb.destroy();
  await db.drop();
});
beforeEach(async () => {
  await db.pool.query(`UPDATE org_claim_marks SET served_at = '-infinity'`);
  await db.pool.query('DELETE FROM jobs');
  await db.pool.query('DELETE FROM runs');
});

/** A queued run of org `org` whose job was due `agoMs` ago. */
async function queue(org: string, agoMs: number, features: string[] = []): Promise<string> {
  const id = `run_${randomUUID()}`;
  const ws = `ws_fc_${org}`;
  await db.pool.query(
    `WITH r AS (
       INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input, trace_id,
                         workspace_id, required_features)
       SELECT $1, w.id, w.definition, 'queued', 'manual', '{}', 'trace', $3, $5 FROM workflows w
        WHERE w.id = $2
       RETURNING id)
     INSERT INTO jobs (run_id, state, run_at, workspace_id)
     SELECT id, 'ready', now() - $4 * interval '1 millisecond', $3 FROM r`,
    [id, wfs.get(org), ws, agoMs, features],
  );
  return id;
}

/** A claim as the worker role makes it; `lockTimeout` makes any wait on a lock fail fast. */
async function claim(
  orgCap: number | null = null,
  features: string[] = [],
  lockTimeout = '5s',
  planCaps = false,
) {
  return kdb.transaction().execute(async (trx) => {
    await sql`SET LOCAL ROLE relay_worker`.execute(trx);
    // The lease service claims across workspaces (REQ-714).
    await sql`SELECT set_config('relay.workspace_id', '*', true)`.execute(trx);
    await sql`SELECT set_config('lock_timeout', ${lockTimeout}, true)`.execute(trx);
    return createRepositories(trx).jobs.claimFair(
      'w-fair',
      30_000,
      orgCap,
      features,
      undefined,
      planCaps,
    );
  });
}

async function orgOf(runId: string | undefined): Promise<string | undefined> {
  const { rows } = await db.pool.query<{ org_id: string }>(
    'SELECT org_id FROM jobs WHERE run_id = $1',
    [runId],
  );
  return rows[0]?.org_id;
}

/** Claims and finishes, as a one-slot worker does, `n` times; returns the orgs served. */
async function serve(n: number): Promise<(string | undefined)[]> {
  const orgs: (string | undefined)[] = [];
  for (let i = 0; i < n; i++) {
    const c = await claim();
    const runId = c?.lease.runId;
    orgs.push(await orgOf(runId));
    await db.pool.query(
      `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL WHERE run_id = $1`,
      [runId],
    );
  }
  return orgs;
}

describe('fair claim', () => {
  it('REQ-742: every org has a served mark from the moment it exists', async () => {
    const { rows } = await db.pool.query<{ org_id: string; served_at: number }>(
      `SELECT org_id, served_at FROM org_claim_marks WHERE org_id LIKE 'org_fc_%' ORDER BY 1`,
    );
    expect(rows.map((r) => r.org_id)).toEqual(['org_fc_a', 'org_fc_b', 'org_fc_c']);
  });

  it('REQ-742: with one org it takes the oldest due job, as claimNext does', async () => {
    await queue('a', 1_000);
    const oldest = await queue('a', 5_000);
    await queue('a', -60_000);
    const c = await claim();
    expect(c?.lease.runId).toBe(oldest);
    expect(c?.lease.reclaimed).toBe(false);
    const { rows } = await db.pool.query<{ status: string }>(
      'SELECT status FROM runs WHERE id = $1',
      [oldest],
    );
    expect(rows).toEqual([{ status: 'running' }]);
  });

  it('REQ-742: one worker alternates between a flooding org and a light one, oldest first within each', async () => {
    for (let i = 0; i < 6; i++) await queue('a', 60_000 + i);
    await queue('b', 1_000);
    await queue('b', 500);
    expect(await serve(5)).toEqual(['org_fc_a', 'org_fc_b', 'org_fc_a', 'org_fc_b', 'org_fc_a']);
  });

  it('REQ-742: an org with fewer live leases goes first, and an expired lease does not count', async () => {
    const a1 = await queue('a', 60_000);
    const a2 = await queue('a', 59_000);
    await queue('a', 58_000);
    await queue('b', 1_000);
    await db.pool.query(
      `UPDATE jobs SET state = 'leased', lease_owner = 'w-other',
              lease_expires_at = now() + interval '1 minute' WHERE run_id = ANY($1)`,
      [[a1, a2]],
    );
    expect(await orgOf((await claim())?.lease.runId)).toBe('org_fc_b');
  });

  it('REQ-742: an org at the cap is skipped, and nothing else due means no claim', async () => {
    const a1 = await queue('a', 60_000);
    await queue('a', 59_000);
    await queue('b', -60_000);
    await db.pool.query(
      `UPDATE jobs SET state = 'leased', lease_owner = 'w-other',
              lease_expires_at = now() + interval '1 minute' WHERE run_id = $1`,
      [a1],
    );
    await expect(claim(1)).resolves.toBeNull();
    expect(await orgOf((await claim(2))?.lease.runId)).toBe('org_fc_a');
  });

  it("REQ-744: with plan caps an org at its plan's running_jobs is skipped, as an org-wide key; without them it is not", async () => {
    await db.pool.query(
      `INSERT INTO org_plans (org_id, plan_key, limits)
       VALUES ('org_fc_a', 'free', '{"running_jobs": 1}'), ('org_fc_b', 'team', '{"running_jobs": null}')
       ON CONFLICT (org_id) DO UPDATE SET limits = EXCLUDED.limits`,
    );
    try {
      const a1 = await queue('a', 60_000);
      const a2 = await queue('a', 59_000);
      await db.pool.query(
        `UPDATE jobs SET state = 'leased', lease_owner = 'w-other',
                lease_expires_at = now() + interval '1 minute' WHERE run_id = $1`,
        [a1],
      );
      await expect(claim(null, [], '5s', true)).resolves.toBeNull();
      // Another org with no running cap is served past the capped one.
      const b = await queue('b', 1_000);
      expect((await claim(null, [], '5s', true))?.lease.runId).toBe(b);
      expect((await claim(null, [], '5s', true))?.lease.runId ?? null).toBeNull();
      // Plan caps off (single mode): the plan is not read.
      expect((await claim(null, [], '5s', false))?.lease.runId).toBe(a2);
    } finally {
      await db.pool.query(`DELETE FROM org_plans WHERE org_id IN ('org_fc_a', 'org_fc_b')`);
    }
  });

  it('REQ-744: the operator override wins over the plan, a cap past int4 is read, and the lower of plan and env cap wins', async () => {
    const setPlan = (limits: string, override: string | null) =>
      db.pool.query(
        `INSERT INTO org_plans (org_id, plan_key, limits, limits_override)
         VALUES ('org_fc_a', 'free', $1::jsonb, $2::jsonb)
         ON CONFLICT (org_id) DO UPDATE SET limits = EXCLUDED.limits,
                                            limits_override = EXCLUDED.limits_override`,
        [limits, override],
      );
    try {
      const a1 = await queue('a', 60_000);
      const a2 = await queue('a', 59_000);
      await db.pool.query(
        `UPDATE jobs SET state = 'leased', lease_owner = 'w-other',
                lease_expires_at = now() + interval '1 minute' WHERE run_id = $1`,
        [a1],
      );
      const next = async (orgCap: number | null) => {
        const c = await claim(orgCap, [], '5s', true);
        if (c !== null) {
          await db.pool.query(
            `UPDATE jobs SET state = 'ready', lease_owner = NULL, lease_expires_at = NULL,
                    run_at = now() - interval '59 seconds' WHERE run_id = $1`,
            [c.lease.runId],
          );
        }
        return c?.lease.runId ?? null;
      };
      // The plan caps at 5; the override lowers it to 1.
      await setPlan('{"running_jobs": 5}', '{"running_jobs": 1}');
      expect(await next(null)).toBeNull();
      // The plan caps at 1; the override lifts it to no cap.
      await setPlan('{"running_jobs": 1}', '{"running_jobs": null}');
      expect(await next(null)).toBe(a2);
      // With a1's lease handed back the org holds none, so only a cap of 0 stops the next claim:
      // an invalid value (a string, a negative, a fraction, an object) is a cap of 0, as is 0.
      const lease = (state: 'ready' | 'leased') =>
        db.pool.query(
          `UPDATE jobs SET state = $2, lease_owner = CASE WHEN $2 = 'leased' THEN 'w-other' END,
                  lease_expires_at = CASE WHEN $2 = 'leased' THEN now() + interval '1 minute' END
            WHERE run_id = $1`,
          [a1, state],
        );
      await lease('ready');
      for (const bad of ['"5"', '-1', '1.5', '{"n": 5}', '0']) {
        await setPlan(`{"running_jobs": ${bad}}`, null);
        expect(await next(null), bad).toBeNull();
      }
      // A non-object plan or override, JSON null included, is refused on write (0136 and 0164
      // CHECKs), so the merge never yields an array that would leave the org uncapped.
      for (const [limits, override] of [
        ['{"running_jobs": 5}', 'null'],
        ['{"running_jobs": 5}', '[]'],
        ['{"running_jobs": 5}', '5'],
        ['null', null],
        ['[]', null],
        ['5', null],
      ] as const) {
        await expect(
          setPlan(limits, override),
          `${limits} ${String(override)}`,
        ).rejects.toMatchObject({ code: '23514' });
      }
      await lease('leased');
      // A cap past int4 is a number like any other, not an error that stops every claim.
      await setPlan('{"running_jobs": 3000000000}', null);
      expect(await next(null)).toBe(a2);
      // Plan 5, env 1: the env cap wins. Plan 1, env 5: the plan wins.
      await setPlan('{"running_jobs": 5}', null);
      expect(await next(1)).toBeNull();
      await setPlan('{"running_jobs": 1}', null);
      expect(await next(5)).toBeNull();
      expect(await next(2)).toBeNull();
      await setPlan('{"running_jobs": 2}', null);
      expect(await next(5)).toBe(a2);
    } finally {
      await db.pool.query(`DELETE FROM org_plans WHERE org_id = 'org_fc_a'`);
    }
  });

  it('REQ-744: the worker gets an org cap only across workspaces, a scoped call is refused, and it never reads the plans', async () => {
    await db.pool.query(
      `INSERT INTO org_plans (org_id, plan_key, limits) VALUES ('org_fc_a', 'free', '{"running_jobs": 3}')
       ON CONFLICT (org_id) DO UPDATE SET limits = EXCLUDED.limits`,
    );
    try {
      const capOf = (ws: string) =>
        kdb.transaction().execute(async (trx) => {
          await sql`SET LOCAL ROLE relay_worker`.execute(trx);
          await sql`SELECT set_config('relay.workspace_id', ${ws}, true)`.execute(trx);
          const { rows } = await sql<{
            cap: string | null;
          }>`SELECT cap FROM relay_org_running_caps() WHERE org_id = 'org_fc_a'`.execute(trx);
          return rows[0]?.cap ?? null;
        });
      expect(await capOf('*')).toBe('3');
      await expect(capOf('ws_fc_a')).rejects.toMatchObject({ code: '42501' });
      await expect(
        kdb.transaction().execute(async (trx) => {
          await sql`SET LOCAL ROLE relay_worker`.execute(trx);
          await sql`SELECT set_config('relay.workspace_id', '*', true)`.execute(trx);
          await sql`SELECT 1 FROM org_plans`.execute(trx);
        }),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await db.pool.query(`DELETE FROM org_plans WHERE org_id = 'org_fc_a'`);
    }
  });

  it('REQ-744: an expired lease of an org at both caps is still reclaimed', async () => {
    await db.pool.query(
      `INSERT INTO org_plans (org_id, plan_key, limits) VALUES ('org_fc_a', 'free', '{"running_jobs": 1}')
       ON CONFLICT (org_id) DO UPDATE SET limits = EXCLUDED.limits`,
    );
    try {
      const a1 = await queue('a', 60_000);
      const a2 = await queue('a', 50_000);
      await db.pool.query(
        `UPDATE jobs SET state = 'leased', lease_owner = 'w-other',
                lease_expires_at = now() + interval '1 minute' WHERE run_id = $1`,
        [a1],
      );
      await db.pool.query(
        `UPDATE jobs SET state = 'leased', lease_owner = 'w-gone',
                lease_expires_at = now() - interval '1 second' WHERE run_id = $1`,
        [a2],
      );
      // Both caps bind (env 1, plan 1) and the expired lease is still reclaimed.
      expect((await claim(1, [], '5s', true))?.lease).toMatchObject({
        runId: a2,
        reclaimed: true,
      });
    } finally {
      await db.pool.query(`DELETE FROM org_plans WHERE org_id = 'org_fc_a'`);
    }
  });

  it('REQ-742: an expired lease is reclaimed before any ready job', async () => {
    await queue('b', 120_000);
    const a1 = await queue('a', 1_000);
    await db.pool.query(
      `UPDATE jobs SET state = 'leased', lease_owner = 'w-gone',
              lease_expires_at = now() - interval '1 second' WHERE run_id = $1`,
      [a1],
    );
    const c = await claim();
    expect(c?.lease).toMatchObject({ runId: a1, reclaimed: true });
  });

  it('REQ-742: a terminal run and a job whose priority credit leaves it not yet due are passed over', async () => {
    const done = await queue('a', 60_000);
    await db.pool.query(`UPDATE runs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [
      done,
    ]);
    const early = await queue('a', 50_000);
    await db.pool.query(`UPDATE jobs SET priority_ms = 120000 WHERE run_id = $1`, [early]);
    const b = await queue('b', 1_000);
    expect((await claim())?.lease.runId).toBe(b);
  });

  it('REQ-742: the worker sets the served mark and nothing else of it; a bad cap is refused', async () => {
    const { rows } = await db.pool.query<{ column_name: string; privilege_type: string }>(
      `SELECT column_name, privilege_type FROM information_schema.role_column_grants
        WHERE grantee = 'relay_worker' AND table_name = 'org_claim_marks'
          AND privilege_type <> 'SELECT' ORDER BY 1`,
    );
    expect(rows).toEqual([{ column_name: 'served_at', privilege_type: 'UPDATE' }]);
    const a = await queue('a', 1_000);
    expect((await claim())?.lease.runId).toBe(a);
    const marks = await db.pool.query<{ org_id: string }>(
      `SELECT org_id FROM org_claim_marks WHERE served_at > '-infinity'`,
    );
    expect(marks.rows).toEqual([{ org_id: 'org_fc_a' }]);
    await expect(claim(0)).rejects.toThrow(RangeError);
  });

  it("REQ-742: a run needing a feature the worker lacks is passed over for another org's", async () => {
    await queue('a', 60_000, ['code_step']);
    const b = await queue('b', 1_000);
    expect((await claim())?.lease.runId).toBe(b);
  });

  it('REQ-742: a claim locks only the job it takes, and a second claimer in the same org does not wait', async () => {
    for (const org of ['a', 'b', 'c']) {
      await queue(org, 10_000);
      await queue(org, 9_000);
    }
    // The first claim's transaction stays open until the checks below are done, then rolls back.
    let done = (): void => undefined;
    const hold = new Promise<void>((resolve) => {
      done = resolve;
    });
    let claimed: (runId: string | undefined) => void = () => undefined;
    const firstClaimed = new Promise<string | undefined>((resolve) => {
      claimed = resolve;
    });
    const first = kdb
      .transaction()
      .execute(async (trx) => {
        const c = await createRepositories(trx).jobs.claimFair('w-1', 30_000, null, []);
        claimed(c?.lease.runId);
        await hold;
        throw new RolledBack();
      })
      .catch((err: unknown) => {
        if (!(err instanceof RolledBack)) throw err;
      });
    try {
      const firstRun = await firstClaimed;
      expect(firstRun).toBeDefined();
      // Every other ready row can still be locked: the claim held one job row, not one per org.
      const { rows } = await db.pool.query<{ run_id: string }>(
        `SELECT run_id FROM jobs WHERE state = 'ready' FOR UPDATE SKIP LOCKED`,
      );
      expect(rows).toHaveLength(5);
      // A second worker goes on while the first holds its org's mark row.
      const second = await claim(null, [], '200ms');
      expect(second?.lease.runId).not.toBe(firstRun);
    } finally {
      done();
      await first;
    }
  });
});

it('REQ-742: orgs made before the marks table get a mark on upgrade', async () => {
  const old = await createTestDatabase({ empty: true });
  try {
    const files = (await readdir(new URL('../../../migrations/', import.meta.url))).sort();
    await migrate({
      databaseUrl: old.url,
      count: files.findIndex((f) => f.endsWith('_org_claim_marks.sql')),
    });
    await old.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_old', 'Old')`);
    await migrate({ databaseUrl: old.url });
    await old.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_new', 'New')`);
    const { rows } = await old.pool.query<{ org_id: string }>(
      'SELECT org_id FROM org_claim_marks ORDER BY 1',
    );
    expect(rows.map((r) => r.org_id)).toEqual(['org_default', 'org_new', 'org_old']);
  } finally {
    await old.drop();
  }
});
