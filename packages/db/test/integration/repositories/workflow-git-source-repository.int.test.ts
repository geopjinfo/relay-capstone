import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type NewGitSource,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import { insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let pool: pg.Pool;
let uow: UnitOfWork<Repositories>;

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 4,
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

const link = (commitSha: string): NewGitSource => ({
  repository: 'https://github.com/acme/flows',
  path: 'relay/workflows/wf.json',
  ref: 'main',
  commitSha,
});

describe('workflow git source repository', () => {
  it('REQ-504: sets, replaces, reads and removes the link of a workflow', async () => {
    const wf = await insertWorkflow(pool);
    expect(await inTx((r) => r.workflowGitSources.get(wf))).toBeNull();

    const first = await inTx((r) => r.workflowGitSources.put(wf, link('a'.repeat(40)), 'usr_a'));
    expect(first).toMatchObject({ workflowId: wf, commitSha: 'a'.repeat(40), updatedBy: 'usr_a' });

    const second = await inTx((r) => r.workflowGitSources.put(wf, link('b'.repeat(64)), 'key_b'));
    expect(second).toMatchObject({ commitSha: 'b'.repeat(64), updatedBy: 'key_b' });
    expect(second.updatedAt.getTime()).toBeGreaterThanOrEqual(first.updatedAt.getTime());
    expect(await inTx((r) => r.workflowGitSources.get(wf))).toEqual(second);

    expect(await inTx((r) => r.workflowGitSources.remove(wf))).toEqual(second);
    expect(await inTx((r) => r.workflowGitSources.remove(wf))).toBeNull();
    expect(await inTx((r) => r.workflowGitSources.get(wf))).toBeNull();
  });

  it('REQ-504: the table refuses a link the contract would refuse', async () => {
    const wf = await insertWorkflow(pool);
    const bad: NewGitSource[] = [
      { ...link('a'.repeat(40)), repository: 'http://github.com/acme/flows' },
      { ...link('a'.repeat(40)), repository: 'https://u:t@github.com/acme/flows' },
      { ...link('a'.repeat(40)), path: '/etc/passwd' },
      { ...link('a'.repeat(40)), path: 'relay/../secrets.json' },
      { ...link('a'.repeat(40)), ref: 'main branch' },
      link('A'.repeat(40)),
      link('a'.repeat(39)),
    ];
    for (const source of bad) {
      await expect(inTx((r) => r.workflowGitSources.put(wf, source, 'usr_a'))).rejects.toThrow(
        /check constraint/,
      );
    }
  });
});
