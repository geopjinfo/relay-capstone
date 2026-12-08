import { createHash } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let pool: pg.Pool;
let uow: UnitOfWork<Repositories>;

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 6,
      applicationName: 'relay-api:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  uow = createUnitOfWork(createDb(pool), createRepositories);
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

function inTx<T>(fn: (r: Repositories) => Promise<T>): Promise<T> {
  return uow.transaction(async (r) => ({ ok: true, value: await fn(r) })).then((res) => res.value);
}

const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const save = (name: string, body: string) =>
  inTx((r) => r.prompts.save(name, body, sha(body), 'usr_a'));

describe('prompt repository (REQ-282)', () => {
  it('REQ-282: saves versions by name, keeps the same text as the same version, lists the newest', async () => {
    const one = await save('triage', 'Classify {{trigger.body.text}}');
    expect(one).toMatchObject({ created: true, prompt: { name: 'triage', version: 1 } });
    const again = await save('triage', 'Classify {{trigger.body.text}}');
    expect(again).toMatchObject({ created: false, prompt: { version: 1 } });
    const two = await save('triage', 'Classify this: {{trigger.body.text}}');
    expect(two).toMatchObject({ created: true, prompt: { version: 2 } });
    await save('reply', 'Draft a reply');

    const current = await inTx((r) => r.prompts.listCurrent());
    expect(current.map((p) => [p.name, p.version])).toEqual([
      ['reply', 1],
      ['triage', 2],
    ]);
    const history = await inTx((r) => r.prompts.history('triage'));
    expect(history.map((p) => p.version)).toEqual([2, 1]);
    expect(history[1]?.hash).toBe(sha('Classify {{trigger.body.text}}'));
  });

  it('REQ-282: concurrent saves of one name number in turn', async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, (_, i) => save('busy', `text ${String(i)}`)),
    );
    expect(results.every((r) => r.created)).toBe(true);
    expect(results.map((r) => r.prompt.version).sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it('REQ-282: an older version stays addressable by its hash', async () => {
    await save('old', 'first text');
    await save('old', 'second text');
    const bodies = await inTx((r) =>
      r.prompts.bodiesByHash([sha('first text'), sha('second text'), 'f'.repeat(64)]),
    );
    expect(bodies.get(sha('first text'))).toBe('first text');
    expect(bodies.get(sha('second text'))).toBe('second text');
    expect(bodies.has('f'.repeat(64))).toBe(false);
    expect((await inTx((r) => r.prompts.bodiesByHash([]))).size).toBe(0);
  });

  it('REQ-282: the table refuses a malformed hash or name and holds versions as written', async () => {
    await expect(
      pool.query(
        `INSERT INTO prompts (workspace_id, name, version, hash, body, created_by)
         VALUES ('ws_default', 'x', 1, 'NOTAHASH', 'b', 'u')`,
      ),
    ).rejects.toThrow(/prompts_hash_check/);
    await expect(
      pool.query(
        `INSERT INTO prompts (workspace_id, name, version, hash, body, created_by)
         VALUES ('ws_default', 'Bad Name', 1, $1, 'b', 'u')`,
        ['d'.repeat(64)],
      ),
    ).rejects.toThrow(/prompts_name_check/);
  });
});
