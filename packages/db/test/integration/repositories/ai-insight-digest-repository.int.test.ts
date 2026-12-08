import { DomainError } from '@relay/engine';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createAiInsightDigestRepository,
  createDb,
  createPool,
  createUnitOfWork,
  DEFAULT_SCOPE,
  MAX_INSIGHT_DIGESTS,
  type AiInsightDigestRepository,
  type UnitOfWork,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-599 part two, D-1742: the weekly digests the api stores once and lists.

let db: TestDatabase;
let pool: pg.Pool;
let uow: UnitOfWork<{ digests: AiInsightDigestRepository }>;

const id = (n: number) => `aid_${n.toString(16).padStart(32, '0')}`;
const run = <T>(fn: (d: AiInsightDigestRepository) => Promise<T>) =>
  uow.transaction(async ({ digests }) => ({ ok: true as const, value: await fn(digests) }));

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 4,
      applicationName: 'relay-api',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  uow = createUnitOfWork(createDb(pool), (ex) => ({
    digests: createAiInsightDigestRepository(ex, DEFAULT_SCOPE),
  }));
  await db.pool.query(
    `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_other', 'org_default', 'Other')`,
  );
});

afterAll(async () => {
  await pool.end();
  await db.drop();
});

describe('ai insight digest repository', () => {
  it('REQ-599: stores a week once, so of two stores racing only one gets the row to send', async () => {
    expect((await run((d) => d.has('2026-11-30'))).value).toBe(false);
    const both = await Promise.all(
      [1, 2].map((n) =>
        run((d) => d.store({ id: id(n), weekFrom: '2026-11-30', insights: { n } })),
      ),
    );
    const stored = both.map((r) => r.value).filter((v) => v !== null);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      workspaceId: DEFAULT_SCOPE.workspaceId,
      weekFrom: '2026-11-30',
      weekTo: '2026-12-06',
    });
    expect(stored[0]?.seq).toMatch(/^\d+$/);
    expect((await run((d) => d.has('2026-11-30'))).value).toBe(true);
    const rows = await db.pool.query(`SELECT count(*)::int AS n FROM ai_insight_digests`);
    expect(rows.rows[0]).toEqual({ n: 1 });
  });

  it('REQ-599: lists the newest weeks first, at most the cap, and never another workspace', async () => {
    for (let w = 1; w <= MAX_INSIGHT_DIGESTS + 1; w++) {
      const monday = new Date(Date.UTC(2026, 10, 30) - w * 7 * 86_400_000)
        .toISOString()
        .slice(0, 10);
      await run((d) => d.store({ id: id(100 + w), weekFrom: monday, insights: { w } }));
    }
    await db.pool.query(
      `INSERT INTO ai_insight_digests (id, workspace_id, week_from, week_to, insights)
       VALUES ($1, 'ws_other', '2026-12-07', '2026-12-13', '{"other": true}')`,
      [id(999)],
    );
    const list = (await run((d) => d.list(MAX_INSIGHT_DIGESTS))).value;
    expect(list).toHaveLength(MAX_INSIGHT_DIGESTS);
    expect(list.map((x) => x.weekFrom).slice(0, 3)).toEqual([
      '2026-11-30',
      '2026-11-23',
      '2026-11-16',
    ]);
    expect(list.every((x) => x.workspaceId === DEFAULT_SCOPE.workspaceId)).toBe(true);
    expect(list[1]?.insights).toEqual({ w: 1 });
  });

  it('REQ-599: refuses a week that does not start on a UTC Monday, and a bad limit', async () => {
    await expect(run((d) => d.has('2026-12-01'))).rejects.toThrow(DomainError);
    await expect(
      run((d) => d.store({ id: id(5), weekFrom: '2026-13-01', insights: {} })),
    ).rejects.toThrow(DomainError);
    await expect(run((d) => d.list(MAX_INSIGHT_DIGESTS + 1))).rejects.toThrow(DomainError);
    await expect(run((d) => d.list(0))).rejects.toThrow(DomainError);
  });

  it('REQ-599: the table refuses a week that is not Monday to Sunday', async () => {
    await expect(
      db.pool.query(
        `INSERT INTO ai_insight_digests (id, workspace_id, week_from, week_to, insights)
         VALUES ($1, 'ws_default', '2026-12-01', '2026-12-07', '{}')`,
        [id(6)],
      ),
    ).rejects.toThrow(/check constraint/);
    await expect(
      db.pool.query(
        `INSERT INTO ai_insight_digests (id, workspace_id, week_from, week_to, insights)
         VALUES ($1, 'ws_default', '2026-12-07', '2026-12-14', '{}')`,
        [id(7)],
      ),
    ).rejects.toThrow(/ai_insight_digests_week/);
  });
});
