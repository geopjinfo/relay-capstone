import pg from 'pg';
import { loadCatalog } from '../../src/repositories/catalog-repository.js';
import { describe, expect, it } from 'vitest';
import { rollbackAfter, type RollbackClient } from '../../src/repositories/rollback.js';

function client(rollback: () => Promise<unknown>): RollbackClient & { sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    query: (text) => {
      sent.push(text);
      return rollback();
    },
  };
}

describe('rollbackAfter', () => {
  it('REQ-521: a clean rollback leaves the original error as it was', async () => {
    const c = client(() => Promise.resolve());
    const original = new Error('seed failed');
    expect(await rollbackAfter(c, original)).toBeUndefined();
    expect(c.sent).toEqual(['ROLLBACK']);
    expect(original.cause).toBeUndefined();
  });

  it('REQ-521: a failed rollback becomes the cause of the original error and is returned', async () => {
    const lost = new Error('connection terminated');
    const original = new Error('seed failed');
    expect(
      await rollbackAfter(
        client(() => Promise.reject(lost)),
        original,
      ),
    ).toBe(lost);
    expect(original.cause).toBe(lost);
  });

  it('REQ-521: a failed rollback never replaces a cause the original already has', async () => {
    const lost = new Error('connection terminated');
    const first = new Error('constraint');
    const original = new Error('seed failed', { cause: first });
    expect(
      await rollbackAfter(
        client(() => Promise.reject(lost)),
        original,
      ),
    ).toBe(lost);
    expect(original.cause).toBe(first);
  });
});

/** A pool whose one client fails the statement after BEGIN, then fails the ROLLBACK too. */
function failingPool() {
  const original = new Error('statement failed');
  const rollback = new Error('connection lost');
  const released: unknown[] = [];
  const client = {
    query: (text: string) =>
      text.startsWith('BEGIN')
        ? Promise.resolve({ rows: [] })
        : Promise.reject(text === 'ROLLBACK' ? rollback : original),
    release: (err?: unknown) => {
      released.push(err);
    },
  };
  // A real pool that never dials: only its checkout is replaced.
  const pool = Object.assign(new pg.Pool(), { connect: () => Promise.resolve(client) });
  pool.on('error', () => undefined);
  return { pool, original, rollback, released };
}

it('REQ-521: a catalog read whose rollback fails throws its own error and drops the client', async () => {
  const { pool, original, rollback, released } = failingPool();
  const thrown: unknown = await loadCatalog(pool).catch((err: unknown) => err);
  expect(thrown).toBe(original);
  expect(original.cause).toBe(rollback);
  expect(released).toEqual([rollback]);
});
