import { DummyDriver, Kysely, PostgresDialect } from 'kysely';
import { describe, expect, it, vi } from 'vitest';
import { createUnitOfWork, deadlockRetryDelayMs, type Database } from '@relay/db';

describe('deadlockRetryDelayMs', () => {
  it.each([
    [0, 10],
    [0.5, 30],
    [0.999_999, 50],
  ])('REQ-065: maps random %f to %f ms, inside 10 to 50 ms', (random, ms) => {
    expect(deadlockRetryDelayMs(() => random)).toBeCloseTo(ms, 3);
  });

  it('REQ-065: stays inside 10 to 50 ms with the real random source', () => {
    const samples = Array.from({ length: 1_000 }, () => deadlockRetryDelayMs());
    expect(Math.min(...samples)).toBeGreaterThanOrEqual(10);
    expect(Math.max(...samples)).toBeLessThan(50);
  });
});

describe('unit of work workspace', () => {
  it('REQ-714: a workspace function that throws stops the transaction before it sends anything', async () => {
    const dialect = new PostgresDialect({
      pool: () => Promise.reject(new Error('the test uses a dummy driver')),
    });
    vi.spyOn(dialect, 'createDriver').mockReturnValue(new DummyDriver());
    const sent: string[] = [];
    const db = new Kysely<Database>({
      dialect,
      log: (event) => {
        sent.push(event.query.sql);
      },
    });
    const begun = vi.spyOn(db, 'startTransaction');
    let scope: string | undefined;
    const uow = createUnitOfWork(db, () => ({}), {
      workspaceId: () => {
        if (scope === undefined) throw new Error('no scope');
        return scope;
      },
    });
    try {
      await expect(uow.transaction(() => Promise.resolve({ ok: true }))).rejects.toThrow(
        'no scope',
      );
      expect(begun).not.toHaveBeenCalled();
      expect(sent).toEqual([]);
      scope = 'ws_b';
      await uow.transaction(() => Promise.resolve({ ok: true }));
      expect(sent).toEqual(['SELECT set_config($1, $2, true)']);
    } finally {
      await db.destroy();
    }
  });
});
