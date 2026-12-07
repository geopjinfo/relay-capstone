import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createTeamsLinkRepository,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
  withWorkspace,
  type TeamsLinkRepository,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let apiPool: pg.Pool;
const API_LOGIN = `relay_api_login_${randomBytes(4).toString('hex')}`;
const API_PASSWORD = randomBytes(12).toString('hex');

const sha = (s: string): Buffer => createHash('sha256').update(s).digest();
const TTL = 600;
let n = 0;
const TENANT = '11111111-2222-3333-4444-555555555555';
const teamsUser = () => ({
  tenantId: TENANT,
  aadObjectId: `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
});
const names = { userName: 'Ana Lima' };
const offer = (
  l: TeamsLinkRepository,
  code: string,
  account: { tenantId: string; aadObjectId: string },
) => l.offerCode(sha(code), { ...account, ...names }, TTL);

async function newUser(): Promise<string> {
  const id = `usr_${randomUUID()}`;
  await db.pool.query('INSERT INTO users (id, email) VALUES ($1, $2)', [id, `${id}@example.com`]);
  return id;
}

/** Runs as the api's login, in a workspace, so the row-level policies apply as in production. */
function asApi<T>(
  fn: (links: TeamsLinkRepository) => Promise<T>,
  workspaceId = DEFAULT_WORKSPACE_ID,
) {
  return withWorkspace(createDb(apiPool), workspaceId, (ex) =>
    fn(createTeamsLinkRepository(ex, DEFAULT_SCOPE)),
  );
}

beforeAll(async () => {
  db = await createTestDatabase();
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
});
afterAll(async () => {
  await apiPool.end();
  await db.pool.query(`DROP ROLE IF EXISTS ${API_LOGIN}`);
  await db.drop();
});

describe('teams link repository', () => {
  it('REQ-462: a code links its Teams user once; a second redeem finds nothing', async () => {
    const user = await newUser();
    const account = teamsUser();
    await asApi((l) => offer(l, 'code-1', account));
    expect(await asApi((l) => l.userFor(account))).toBeNull();
    expect(await asApi((l) => l.redeem(sha('code-1'), user))).toEqual({
      account,
      previousUserId: null,
    });
    expect(await asApi((l) => l.userFor(account))).toBe(user);
    const other = await newUser();
    expect(await asApi((l) => l.redeem(sha('code-1'), other))).toBeNull();
    expect(await asApi((l) => l.userFor(account))).toBe(user);
    // Only the hash is stored.
    const raw = await db.pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM teams_link_codes WHERE code_hash = $1`,
      [Buffer.from('code-1')],
    );
    expect(raw.rows[0]?.n).toBe('0');
  });

  it('REQ-462: an expired or unknown code links nobody', async () => {
    const user = await newUser();
    const account = teamsUser();
    await asApi((l) => offer(l, 'code-2', account));
    await db.pool.query(
      `UPDATE teams_link_codes SET created_at = now() - interval '20 minutes',
         expires_at = now() - interval '1 second' WHERE code_hash = $1`,
      [sha('code-2')],
    );
    expect(await asApi((l) => l.redeem(sha('code-2'), user))).toBeNull();
    expect(await asApi((l) => l.redeem(sha('never-offered'), user))).toBeNull();
    expect(await asApi((l) => l.userFor(account))).toBeNull();
  });

  it("REQ-462: a new code replaces the Teams user's unspent one", async () => {
    const user = await newUser();
    const account = teamsUser();
    await asApi((l) => offer(l, 'code-3a', account));
    await asApi((l) => offer(l, 'code-3b', account));
    expect(await asApi((l) => l.redeem(sha('code-3a'), user))).toBeNull();
    expect((await asApi((l) => l.redeem(sha('code-3b'), user)))?.account).toEqual(account);
  });

  it('REQ-462: linking again moves the Teams user; links list and unlink per user', async () => {
    const first = await newUser();
    const second = await newUser();
    const account = teamsUser();
    await asApi((l) => offer(l, 'code-4a', account));
    await asApi((l) => l.redeem(sha('code-4a'), first));
    await asApi((l) => offer(l, 'code-4b', account));
    expect((await asApi((l) => l.redeem(sha('code-4b'), second)))?.previousUserId).toBe(first);
    expect(await asApi((l) => l.userFor(account))).toBe(second);
    expect(await asApi((l) => l.linksOf(first))).toEqual([]);
    const links = await asApi((l) => l.linksOf(second));
    expect(links.map(({ tenantId, aadObjectId }) => ({ tenantId, aadObjectId }))).toEqual([
      account,
    ]);
    expect(links[0]?.linkedAt).toBeInstanceOf(Date);
    expect(await asApi((l) => l.unlink(first, account))).toBe(false);
    expect(await asApi((l) => l.unlink(second, account))).toBe(true);
    expect(await asApi((l) => l.userFor(account))).toBeNull();
  });

  it('REQ-462: deleting the Relay user removes their links', async () => {
    const user = await newUser();
    const account = teamsUser();
    await asApi((l) => offer(l, 'code-5', account));
    await asApi((l) => l.redeem(sha('code-5'), user));
    await db.pool.query('DELETE FROM users WHERE id = $1', [user]);
    expect(await asApi((l) => l.userFor(account))).toBeNull();
  });

  it('REQ-462: the api login sees no link or code outside its workspace', async () => {
    const user = await newUser();
    const account = teamsUser();
    await asApi((l) => offer(l, 'code-6', account));
    // Another workspace's session hides the rows even from a repository naming the default one.
    expect(await asApi((l) => l.redeem(sha('code-6'), user), 'ws_other')).toBeNull();
    await asApi((l) => l.redeem(sha('code-6'), user));
    expect(await asApi((l) => l.userFor(account), 'ws_other')).toBeNull();
    expect(await asApi((l) => l.userFor(account))).toBe(user);
  });

  it('REQ-462: a preview names the account and expiry without spending the code', async () => {
    const account = teamsUser();
    const before = Date.now();
    const expires = await asApi((l) => offer(l, 'code-8', account));
    // Set by the database's clock: ten minutes from the offer.
    expect(expires.getTime()).toBeGreaterThan(before + (TTL - 30) * 1_000);
    expect(expires.getTime()).toBeLessThan(before + (TTL + 30) * 1_000);
    expect(await asApi((l) => l.preview(sha('code-8')))).toEqual({
      ...account,
      ...names,
      expiresAt: expires,
    });
    const user = await newUser();
    await asApi((l) => l.redeem(sha('code-8'), user));
    expect(await asApi((l) => l.preview(sha('code-8')))).toBeNull();
  });

  it('REQ-462: offers for one Teams user at the same time leave one live code', async () => {
    const account = teamsUser();
    await Promise.all(
      ['race-a', 'race-b', 'race-c', 'race-d'].map((c) => asApi((l) => offer(l, c, account))),
    );
    const live = await db.pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM teams_link_codes
       WHERE aad_object_id = $1 AND used_at IS NULL`,
      [account.aadObjectId],
    );
    expect(live.rows[0]?.n).toBe('1');
  });

  it('REQ-462: an offer sweeps codes that ended over a day ago', async () => {
    const account = teamsUser();
    await asApi((l) => offer(l, 'old-code', account));
    const user = await newUser();
    await asApi((l) => l.redeem(sha('old-code'), user));
    await db.pool.query(
      `UPDATE teams_link_codes SET created_at = now() - interval '2 days',
         expires_at = now() - interval '2 days' + interval '10 minutes' WHERE code_hash = $1`,
      [sha('old-code')],
    );
    await asApi((l) => offer(l, 'new-code', teamsUser()));
    const left = await db.pool.query('SELECT 1 FROM teams_link_codes WHERE code_hash = $1', [
      sha('old-code'),
    ]);
    expect(left.rowCount).toBe(0);
  });

  it('REQ-462: ids that are not lower-case GUIDs are refused by the table', async () => {
    for (const account of [
      { tenantId: TENANT, aadObjectId: '29:not-an-object-id' },
      { tenantId: TENANT, aadObjectId: '0000000A-0000-4000-8000-00000000000B' },
    ]) {
      await expect(asApi((l) => offer(l, 'code-7', account))).rejects.toMatchObject({
        code: '23514',
      });
    }
  });
});
