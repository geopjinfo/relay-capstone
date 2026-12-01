import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { BUNDLED_DATA_DIR } from '../../src/data/dataset-files.js';
import { DatasetError } from '../../src/domain/dataset.js';
import { migrateTrustdesk } from '../../src/migrate.js';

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
    expect(result.applied).toEqual(['0001_trustdesk']);
    const relayAfter = await db.pool.query('SELECT name FROM public.pgmigrations ORDER BY id');
    expect(relayAfter.rows).toEqual(relayBefore.rows);
    expect(result.seeded).toEqual({
      customers: await count('customers'),
      orders: await count('orders'),
      tickets: await count('tickets'),
      tools: await count('tools'),
      kb_documents: await count('kb_documents'),
      eval_cases: await count('eval_cases'),
    });
    expect(await count('ticket_labels')).toBe(result.seeded.tickets);
    const tables = await db.pool.query<{ t: string }>(
      "SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'trustdesk' ORDER BY 1",
    );
    expect(tables.rows.map((r) => r.t)).toEqual([
      'customers',
      'eval_cases',
      'kb_documents',
      'orders',
      'pgmigrations',
      'ticket_labels',
      'tickets',
      'tools',
    ]);
  }, 60_000);

  it('REQ-540: a rerun applies nothing and updates rows in place without duplicates', async () => {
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
    const o = await db.pool.query<{ total: string; until: string | null }>(
      "SELECT total::text AS total, eligible_return_until::text AS until FROM trustdesk.orders WHERE order_id = 'ord_5001'",
    );
    expect(o.rows[0]).toEqual({ total: '6499.00', until: '2026-11-19' });
  }, 60_000);
});
