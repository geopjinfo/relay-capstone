import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { BUNDLED_DATA_DIR } from '../../src/data/dataset-files.js';
import { DatasetError } from '../../src/domain/dataset.js';
import { migrateTrustdesk } from '../../src/migrate.js';
import { SeedSourceError } from '../../src/repositories/seed-repository.js';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
}, 60_000);
afterAll(async () => {
  await db.drop();
});

const count = async (table: string): Promise<number> => {
  const r = await db.pool.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM trustdesk.${table}`,
  );
  return Number(r.rows[0]?.n);
};

describe('trustdesk migrate', () => {
  it('REQ-540: a bad dataset writes nothing, not even the schema', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'trustdesk-bad-'));
    try {
      await cp(BUNDLED_DATA_DIR, dir, { recursive: true });
      await writeFile(join(dir, 'customers.json'), '[{"customer_id": "nope"}]');
      await expect(migrateTrustdesk({ databaseUrl: db.url, dataDir: dir })).rejects.toBeInstanceOf(
        DatasetError,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const schema = await db.pool.query(
      "SELECT 1 FROM information_schema.schemata WHERE schema_name = 'trustdesk'",
    );
    expect(schema.rowCount).toBe(0);
  }, 60_000);

  it("REQ-540: applies into the trustdesk schema, leaves Relay's migrations alone and seeds", async () => {
    const relayBefore = await db.pool.query('SELECT name FROM public.pgmigrations ORDER BY id');
    const result = await migrateTrustdesk({ databaseUrl: db.url });
    expect(result.applied).toEqual([
      '0001_trustdesk',
      '0002_kb_chunks',
      '0003_policy_rules',
      '0004_desk_actions',
      '0005_tool_calls',
      '0006_guard_escalation',
    ]);
    const relayAfter = await db.pool.query('SELECT name FROM public.pgmigrations ORDER BY id');
    expect(relayAfter.rows).toEqual(relayBefore.rows);
    expect(result.seeded).toEqual({
      customers: await count('customers'),
      orders: await count('orders'),
      tickets: await count('tickets'),
      tools: await count('tools'),
      kb_documents: await count('kb_documents'),
      kb_chunks: await count('kb_chunks'),
      eval_cases: await count('eval_cases'),
    });
    expect(await count('ticket_labels')).toBe(result.seeded.tickets);
    const tables = await db.pool.query<{ t: string }>(
      "SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'trustdesk' ORDER BY 1",
    );
    expect(tables.rows.map((r) => r.t)).toEqual([
      'customers',
      'escalations',
      'eval_cases',
      'kb_chunks',
      'kb_documents',
      'orders',
      'pgmigrations',
      'policy_rules',
      'reply_drafts',
      'seed_source',
      'ticket_labels',
      'tickets',
      'tool_calls',
      'tools',
    ]);
  }, 60_000);

  it('REQ-540: a rerun applies nothing and updates rows in place without duplicates', async () => {
    await migrateTrustdesk({ databaseUrl: db.url });
    await db.pool.query(
      "UPDATE trustdesk.tickets SET subject = 'changed' WHERE ticket_id = 'tkt_9001'",
    );
    const before = await db.pool.query<{ at: Date }>(
      "SELECT ingested_at AS at FROM trustdesk.kb_documents WHERE doc_id = 'KB-REFUND-001'",
    );
    const again = await migrateTrustdesk({ databaseUrl: db.url });
    expect(again.applied).toEqual([]);
    expect(await count('tickets')).toBe(again.seeded.tickets);
    const t = await db.pool.query<{ subject: string }>(
      "SELECT subject FROM trustdesk.tickets WHERE ticket_id = 'tkt_9001'",
    );
    expect(t.rows[0]?.subject).not.toBe('changed');
    const after = await db.pool.query<{ at: Date }>(
      "SELECT ingested_at AS at FROM trustdesk.kb_documents WHERE doc_id = 'KB-REFUND-001'",
    );
    // An unchanged document keeps its ingestion time.
    expect(after.rows[0]?.at).toEqual(before.rows[0]?.at);
  }, 60_000);

  it('REQ-540: keeps the money and dates as given', async () => {
    await migrateTrustdesk({ databaseUrl: db.url });
    const o = await db.pool.query<{ total: string; until: string | null }>(
      "SELECT total::text AS total, eligible_return_until::text AS until FROM trustdesk.orders WHERE order_id = 'ord_5001'",
    );
    expect(o.rows[0]).toEqual({ total: '6499.00', until: '2026-11-19' });
  }, 60_000);

  it('REQ-540: a seed that fails partway leaves every table as it was', async () => {
    await migrateTrustdesk({ databaseUrl: db.url });
    const dir = await mkdtemp(join(tmpdir(), 'trustdesk-big-'));
    try {
      await cp(BUNDLED_DATA_DIR, dir, { recursive: true });
      const customersFile = join(dir, 'customers.json');
      await writeFile(
        customersFile,
        (await readFile(customersFile, 'utf8')).replace('Meera Iyer', 'Renamed'),
      );
      // Valid to the schema, too big for numeric(12, 2): fails after customers are written.
      const ordersFile = join(dir, 'orders.json');
      await writeFile(
        ordersFile,
        (await readFile(ordersFile, 'utf8')).replace('"total": 6499', '"total": 1e13'),
      );
      await db.pool.query('UPDATE trustdesk.seed_source SET source = $1', [dir]);
      // 22003: numeric overflow, so the failure is the one this test means.
      await expect(migrateTrustdesk({ databaseUrl: db.url, dataDir: dir })).rejects.toMatchObject({
        code: '22003',
      });
    } finally {
      await db.pool.query("UPDATE trustdesk.seed_source SET source = 'bundled'");
      await rm(dir, { recursive: true, force: true });
    }
    const c = await db.pool.query<{ name: string }>(
      "SELECT name FROM trustdesk.customers WHERE customer_id = 'cus_1001'",
    );
    expect(c.rows[0]?.name).toBe('Meera Iyer');
  }, 60_000);

  it('REQ-540: refuses to mix a second dataset into a seeded database', async () => {
    await migrateTrustdesk({ databaseUrl: db.url });
    const before = await count('tickets');
    const dir = await mkdtemp(join(tmpdir(), 'trustdesk-other-'));
    try {
      await cp(BUNDLED_DATA_DIR, dir, { recursive: true });
      await expect(migrateTrustdesk({ databaseUrl: db.url, dataDir: dir })).rejects.toBeInstanceOf(
        SeedSourceError,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    expect(await count('tickets')).toBe(before);
    const src = await db.pool.query<{ source: string }>('SELECT source FROM trustdesk.seed_source');
    expect(src.rows).toEqual([{ source: 'bundled' }]);
  }, 60_000);
});
