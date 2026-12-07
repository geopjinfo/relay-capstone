import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createIntegrationRepository,
  createUnitOfWork,
  INTEGRATION_VERSIONS_LISTED,
  type IntegrationRepository,
  type NewIntegrationVersion,
  type UnitOfWork,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let uow: UnitOfWork<{ integrations: IntegrationRepository }>;

beforeAll(async () => {
  db = await createTestDatabase();
  uow = createUnitOfWork(createDb(db.pool), (ex) => ({
    integrations: createIntegrationRepository(ex, { workspaceId: 'ws_default' }),
  }));
});
afterAll(async () => {
  await db.drop();
});

const version = (name: string, n: number, sha: string): NewIntegrationVersion => ({
  name,
  version: n,
  openapi: '3.1.0',
  title: 'T',
  apiVersion: '1',
  servers: [],
  specSha256: sha.repeat(64),
  sourceUrl: null,
  skipped: [],
  warnings: [],
  defs: new Map(),
  operations: [],
});

/** Reserves and stores one version; `hold` runs between the two while the row lock is held. */
function write(name: string, sha: string, hold: () => Promise<void> = () => Promise.resolve()) {
  return uow.transaction(async ({ integrations }) => {
    const r = await integrations.reserve(name);
    await hold();
    await integrations.addVersion(version(name, r.version, sha));
    return { ok: true as const, version: r.version };
  });
}

/** Resolves once `n` sessions wait on a lock, so a test knows its writers queued. */
async function lockWaiters(n: number): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    const res = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if ((res.rows[0]?.n ?? 0) >= n) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`fewer than ${String(n)} sessions waited on a lock`);
}

function gate(): { wait: () => Promise<void>; open: () => void } {
  const openers: (() => void)[] = [];
  const opened = new Promise<void>((resolve) => {
    openers.push(resolve);
  });
  return {
    wait: () => opened,
    open: () => {
      for (const o of openers) o();
    },
  };
}

describe('integration repository', () => {
  it('REQ-493: writers that queue behind a first import of a name each get the next version', async () => {
    const held = gate();
    const first = write('Fresh', 'a', held.wait);
    await new Promise((r) => setTimeout(r, 50));
    const queued = [write('Fresh', 'b'), write('Fresh', 'c')];
    await lockWaiters(2);
    held.open();
    const results = await Promise.all([first, ...queued]);
    expect(results.map((r) => r.version).sort()).toEqual([1, 2, 3]);
  });

  it('REQ-493: a writer that waits behind a re-import of an existing integration gets the version after it', async () => {
    await write('Kept', 'a');
    const held = gate();
    const first = write('Kept', 'b', held.wait);
    await new Promise((r) => setTimeout(r, 50));
    const second = write('Kept', 'c');
    await lockWaiters(1);
    held.open();
    const [a, b] = await Promise.all([first, second]);
    expect([a.version, b.version]).toEqual([2, 3]);
    const current = await uow.transaction(async ({ integrations }) => ({
      ok: true as const,
      reserved: await integrations.reserve('Kept'),
    }));
    expect(current.reserved.currentSha256).toBe('c'.repeat(64));
  });

  it(`REQ-493: a detail read lists the newest ${String(INTEGRATION_VERSIONS_LISTED)} versions`, async () => {
    for (let i = 0; i < INTEGRATION_VERSIONS_LISTED + 2; i += 1) {
      await write('Many', (i % 16).toString(16));
    }
    const detail = await uow.transaction(async ({ integrations }) => ({
      ok: true as const,
      found: await integrations.get('Many'),
    }));
    const versions = detail.found?.versions ?? [];
    expect(versions).toHaveLength(INTEGRATION_VERSIONS_LISTED);
    expect(versions[0]?.version).toBe(INTEGRATION_VERSIONS_LISTED + 2);
  });

  it('REQ-493: the database refuses a source URL that is not https or keeps a query or fragment', async () => {
    for (const bad of [
      'http://specs.example.com/a.json',
      'https://specs.example.com/a.json?sig=x',
      'https://specs.example.com/a.json#f',
    ]) {
      await expect(
        uow.transaction(async ({ integrations }) => {
          const r = await integrations.reserve('Url');
          await integrations.addVersion({ ...version('Url', r.version, 'e'), sourceUrl: bad });
          return { ok: true as const };
        }),
      ).rejects.toThrow(/integration_versions_source_url_check/);
    }
  });
});
