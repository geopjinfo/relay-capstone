import { randomUUID } from 'node:crypto';
import { Kysely, PostgresDialect } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPool, createRepositories, type Database } from '@relay/db';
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

async function claim(orgCap: number | null = null, features: string[] = []) {
  return kdb
    .transaction()
    .execute((trx) => createRepositories(trx).jobs.claimFair('w-fair', 30_000, orgCap, features));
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
      const second = await claim();
      expect(second?.lease.runId).not.toBe(firstRun);
    } finally {
      done();
      await first;
    }
  });
});
