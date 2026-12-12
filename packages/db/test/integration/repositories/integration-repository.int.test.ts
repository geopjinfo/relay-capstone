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
  authSchemes: [],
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

/**
 * A hold for `write`: `holding` resolves once the writer reached it with the row lock taken, so
 * a test queues the others behind a lock that is held, not behind a guess at how long that takes.
 */
function gate(): { wait: () => Promise<void>; holding: Promise<void>; open: () => void } {
  let reached = (): void => undefined;
  const holding = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let opener = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    opener = resolve;
  });
  return {
    wait: () => {
      reached();
      return opened;
    },
    holding,
    open: () => {
      opener();
    },
  };
}

describe('integration repository', () => {
  it('REQ-493: writers that queue behind a first import of a name each get the next version', async () => {
    const held = gate();
    const first = write('Fresh', 'a', held.wait);
    await Promise.race([held.holding, first]);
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
    await Promise.race([held.holding, first]);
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

  it('REQ-494: stores each operation tags and security and the version auth schemes, and reads a pinned version', async () => {
    const op = (id: string, extra: Partial<NewIntegrationVersion['operations'][number]>) => ({
      id,
      name: id,
      description: null,
      method: 'get',
      path: `/${id}`,
      paramsSchema: { type: 'object' },
      outputSchema: {},
      paramsCheck: { type: 'object' },
      outputCheck: {},
      defNames: [],
      tags: [],
      security: [],
      ...extra,
    });
    const schemes = [{ name: 'token', scheme: { kind: 'bearer', connection_types: ['bearer'] } }];
    await uow.transaction(async ({ integrations }) => {
      const r = await integrations.reserve('Auth');
      await integrations.addVersion({
        ...version('Auth', r.version, 'f'),
        authSchemes: schemes,
        operations: [
          op('refund', { tags: ['Refunds', 'Money'], security: [['token']] }),
          op('health', {}),
          op('legacy', { security: null }),
        ],
      });
      return { ok: true as const };
    });
    await write('Auth', '1');
    const read = await uow.transaction(async ({ integrations }) => ({
      ok: true as const,
      detail: await integrations.get('Auth'),
      v1: await integrations.operation('Auth', 'refund', 1),
      legacy: await integrations.operation('Auth', 'legacy', 1),
      current: await integrations.operation('Auth', 'refund'),
      missing: await integrations.operation('Auth', 'refund', 9),
      checks: await integrations.operationChecks('Auth', 'refund', 1),
      noChecks: await integrations.operationChecks('Auth', 'refund', 9),
      pinned: await integrations.pinnedOperation('Auth', 'refund', 1),
      noPinned: await integrations.pinnedOperation('Auth', 'refund', 9),
    }));
    // REQ-494 (D-1517): publish reads only the method and the two checks of a pinned version.
    expect(read.checks).toEqual({
      method: read.v1?.method,
      paramsCheck: read.v1?.paramsCheck,
      outputCheck: read.v1?.outputCheck,
    });
    expect(read.noChecks).toBeNull();
    // A simulation (D-1881) reads what a run sends: the path and the version's servers too.
    expect(read.pinned).toEqual({
      method: read.v1?.method,
      path: read.v1?.path,
      servers: read.v1?.servers,
      paramsCheck: read.v1?.paramsCheck,
      outputCheck: read.v1?.outputCheck,
    });
    expect(read.noPinned).toBeNull();
    // Version 2's writer recorded an empty scheme list: no schemes, which is not the same as unknown (null).
    expect(read.detail?.authSchemes).toEqual([]);
    expect(read.v1).toMatchObject({
      version: 1,
      tags: ['Refunds', 'Money'],
      security: [['token']],
      authSchemes: schemes,
    });
    expect(read.legacy).toMatchObject({ security: null, tags: [] });
    expect(read.current).toBeNull();
    expect(read.missing).toBeNull();
  });

  it('REQ-494: the database refuses a null tag, more than 20 tags, a security value that is not an array, and non-array auth schemes', async () => {
    await write('Checks', '2');
    const insertOp = (tags: string, security: string) =>
      db.pool.query(
        `INSERT INTO integration_operations (workspace_id, name, version, operation_id, seq, method,
           path, title, params_schema, output_schema, params_check, output_check, def_names, tags,
           security)
         VALUES ('ws_default', 'Checks', 1, 'x', 0, 'get', '/x', 'x', '{}', '{}', '{}', '{}', '{}',
           ${tags}, ${security})`,
      );
    await expect(insertOp(`ARRAY['a', NULL]`, `'[]'`)).rejects.toThrow(
      /integration_operations_tags_check/,
    );
    const many = Array.from({ length: 21 }, (_, i) => `'t${String(i)}'`).join(',');
    await expect(insertOp(`ARRAY[${many}]`, `'[]'`)).rejects.toThrow(
      /integration_operations_tags_check/,
    );
    await expect(insertOp(`'{}'`, `'{"token": []}'`)).rejects.toThrow(
      /integration_operations_security_check/,
    );
    await expect(
      db.pool.query(`UPDATE integration_versions SET auth_schemes = '{}' WHERE name = 'Checks'`),
    ).rejects.toThrow(/integration_versions_auth_schemes_check/);
  });

  it('REQ-511: stores, replaces, reads and removes a mark, and summaries carry its hash', async () => {
    await write('Marked', '3');
    const light = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>';
    const first = { light, dark: null, sha256: 'b'.repeat(64) };
    const read = await uow.transaction(async ({ integrations }) => {
      const missing = await integrations.setMark('Nope', first);
      const set = await integrations.setMark('Marked', first);
      const before = (await integrations.list()).find((i) => i.name === 'Marked')?.mark;
      await integrations.setMark('Marked', { light, dark: light, sha256: 'c'.repeat(64) });
      const after = (await integrations.get('Marked'))?.mark;
      const stored = await integrations.mark('Marked');
      const removed = await integrations.removeMark('Marked');
      const again = await integrations.removeMark('Marked');
      const gone = await integrations.mark('Marked');
      const summary = (await integrations.get('Marked'))?.mark;
      return {
        ok: true as const,
        missing,
        set,
        before,
        after,
        stored,
        removed,
        again,
        gone,
        summary,
      };
    });
    expect(read).toEqual({
      ok: true,
      missing: false,
      set: true,
      before: { sha256: 'b'.repeat(64), hasDark: false },
      after: { sha256: 'c'.repeat(64), hasDark: true },
      stored: { light, dark: light, sha256: 'c'.repeat(64) },
      removed: true,
      again: false,
      gone: null,
      summary: null,
    });
  });

  it('REQ-511: the database refuses an empty or oversized mark and a malformed hash', async () => {
    await write('MarkChecks', '4');
    const insert = (light: string, dark: string, sha: string) =>
      db.pool.query(
        `INSERT INTO integration_marks (workspace_id, name, light, dark, sha256)
         VALUES ('ws_default', 'MarkChecks', $1, $2, $3)`,
        [light, dark, sha],
      );
    const big = 'x'.repeat(32 * 1024 + 1);
    await expect(insert('', '<svg/>', 'a'.repeat(64))).rejects.toThrow(
      /integration_marks_light_check/,
    );
    await expect(insert(big, '<svg/>', 'a'.repeat(64))).rejects.toThrow(
      /integration_marks_light_check/,
    );
    await expect(insert('<svg/>', '', 'a'.repeat(64))).rejects.toThrow(
      /integration_marks_dark_check/,
    );
    await expect(insert('<svg/>', '<svg/>', 'A'.repeat(64))).rejects.toThrow(
      /integration_marks_sha256_check/,
    );
  });
});
