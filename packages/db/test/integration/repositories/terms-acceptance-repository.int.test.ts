import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createTermsAcceptanceRepository,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_WORKSPACE_ID,
  type TermsAcceptanceRepository,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let apiPool: pg.Pool;
let ownerPool: pg.Pool;
let terms: TermsAcceptanceRepository;
const API_LOGIN = `relay_api_terms_${randomBytes(4).toString('hex')}`;
const API_PASSWORD = randomBytes(12).toString('hex');
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA';

async function newUser(): Promise<string> {
  const id = `usr_${randomUUID()}`;
  const users = createUserRepository(createDb(ownerPool));
  expect(
    await users.createLocal({
      id,
      email: `${id}@example.com`,
      displayName: null,
      passwordHash: HASH,
      totp: { kind: 'raw', secret: randomBytes(20) },
      orgId: DEFAULT_ORG_ID,
      orgRole: 'member',
      workspaceId: DEFAULT_WORKSPACE_ID,
      workspaceRole: 'viewer',
    }),
  ).toBe('created');
  return id;
}

beforeAll(async () => {
  db = await createTestDatabase();
  ownerPool = createPool(
    {
      connectionString: db.url,
      max: 2,
      applicationName: 'relay-api:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  await db.pool.query(
    `CREATE ROLE ${API_LOGIN} LOGIN PASSWORD '${API_PASSWORD}' IN ROLE relay_api`,
  );
  const url = new URL(db.url);
  url.username = API_LOGIN;
  url.password = API_PASSWORD;
  apiPool = createPool(
    {
      connectionString: url.toString(),
      max: 2,
      applicationName: 'relay-api:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  // As the api role, so the grants are part of what's tested.
  terms = createTermsAcceptanceRepository(createDb(apiPool));
});
afterAll(async () => {
  await apiPool.end();
  await ownerPool.end();
  await db.pool.query(`DROP ROLE IF EXISTS ${API_LOGIN}`);
  await db.drop();
});

describe('terms acceptances', () => {
  it('REQ-727: an acceptance is stored with its version and context, and the latest is read back', async () => {
    const user = await newUser();
    expect(await terms.latest(user)).toBeNull();
    const first = await terms.accept(user, '2026-12-01', 'signup');
    expect(first).toMatchObject({ version: '2026-12-01', context: 'signup' });
    await db.pool.query(
      `UPDATE terms_acceptances SET accepted_at = now() - interval '1 day' WHERE user_id = $1`,
      [user],
    );
    await terms.accept(user, '2027-01-15', 'reaccept');
    expect(await terms.latest(user)).toMatchObject({ version: '2027-01-15', context: 'reaccept' });
    expect(await terms.hasAccepted(user, '2026-12-01')).toBe(true);
    expect(await terms.hasAccepted(user, '2027-02-01')).toBe(false);
  });

  it('REQ-727: accepting a version again keeps the first record', async () => {
    const user = await newUser();
    const first = await terms.accept(user, 'v3', 'signup');
    const again = await terms.accept(user, 'v3', 'reaccept');
    expect(again).toEqual(first);
  });

  it('REQ-727: two accepts of one version at once both get the single first record', async () => {
    const user = await newUser();
    const [a, b] = await Promise.all([
      terms.accept(user, 'v9', 'signup'),
      terms.accept(user, 'v9', 'reaccept'),
    ]);
    expect(a).toEqual(b);
    const n = await db.pool.query('SELECT 1 FROM terms_acceptances WHERE user_id = $1', [user]);
    expect(n.rowCount).toBe(1);
  });

  it("REQ-727: the api can't change or delete an acceptance", async () => {
    const user = await newUser();
    await terms.accept(user, 'v1', 'signup');
    await expect(
      apiPool.query(`UPDATE terms_acceptances SET terms_version = 'v0'`),
    ).rejects.toThrow(/permission denied/);
    await expect(apiPool.query('DELETE FROM terms_acceptances')).rejects.toThrow(
      /permission denied/,
    );
  });

  it('REQ-727: a version is 1 to 40 safe characters', async () => {
    const user = await newUser();
    expect(await terms.accept(user, `v${'1'.repeat(39)}`, 'signup')).toMatchObject({
      context: 'signup',
    });
    for (const bad of [`v${'1'.repeat(40)}`, 'v 1; drop', '-v1', ''])
      await expect(terms.accept(user, bad, 'signup')).rejects.toThrow(/check constraint/);
  });

  it('REQ-727: deleting a person deletes their acceptances', async () => {
    const user = await newUser();
    await terms.accept(user, 'v1', 'signup');
    await db.pool.query('DELETE FROM users WHERE id = $1', [user]);
    const left = await db.pool.query('SELECT 1 FROM terms_acceptances WHERE user_id = $1', [user]);
    expect(left.rowCount).toBe(0);
  });
});
