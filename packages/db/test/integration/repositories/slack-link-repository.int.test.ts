import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createSlackLinkRepository,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
  withWorkspace,
  type SlackLinkRepository,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let apiPool: pg.Pool;
const API_LOGIN = `relay_api_login_${randomBytes(4).toString('hex')}`;
const API_PASSWORD = randomBytes(12).toString('hex');

const sha = (s: string): Buffer => createHash('sha256').update(s).digest();
const soon = () => new Date(Date.now() + 10 * 60_000);
let n = 0;
const slackUser = () => ({ teamId: 'T0TEAM', userId: `U${String(++n).padStart(6, '0')}` });

async function newUser(): Promise<string> {
  const id = `usr_${randomUUID()}`;
  await db.pool.query('INSERT INTO users (id, email) VALUES ($1, $2)', [id, `${id}@example.com`]);
  return id;
}

/** Runs as the api's login, in a workspace, so the row-level policies apply as in production. */
function asApi<T>(
  fn: (links: SlackLinkRepository) => Promise<T>,
  workspaceId = DEFAULT_WORKSPACE_ID,
) {
  return withWorkspace(createDb(apiPool), workspaceId, (ex) =>
    fn(createSlackLinkRepository(ex, DEFAULT_SCOPE)),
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

describe('slack link repository', () => {
  it('REQ-461: a code links its Slack user once; a second redeem finds nothing', async () => {
    const user = await newUser();
    const account = slackUser();
    await asApi((l) => l.offerCode(sha('code-1'), account, soon()));
    expect(await asApi((l) => l.userFor(account))).toBeNull();
    expect(await asApi((l) => l.redeem(sha('code-1'), user))).toEqual(account);
    expect(await asApi((l) => l.userFor(account))).toBe(user);
    const other = await newUser();
    expect(await asApi((l) => l.redeem(sha('code-1'), other))).toBeNull();
    expect(await asApi((l) => l.userFor(account))).toBe(user);
    // Only the hash is stored.
    const raw = await db.pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM slack_link_codes WHERE code_hash = $1`,
      [Buffer.from('code-1')],
    );
    expect(raw.rows[0]?.n).toBe('0');
  });

  it('REQ-461: an expired or unknown code links nobody', async () => {
    const user = await newUser();
    const account = slackUser();
    await asApi((l) => l.offerCode(sha('code-2'), account, soon()));
    await db.pool.query(
      `UPDATE slack_link_codes SET created_at = now() - interval '20 minutes',
         expires_at = now() - interval '1 second' WHERE code_hash = $1`,
      [sha('code-2')],
    );
    expect(await asApi((l) => l.redeem(sha('code-2'), user))).toBeNull();
    expect(await asApi((l) => l.redeem(sha('never-offered'), user))).toBeNull();
    expect(await asApi((l) => l.userFor(account))).toBeNull();
  });

  it("REQ-461: a new code replaces the Slack user's unspent one", async () => {
    const user = await newUser();
    const account = slackUser();
    await asApi((l) => l.offerCode(sha('code-3a'), account, soon()));
    await asApi((l) => l.offerCode(sha('code-3b'), account, soon()));
    expect(await asApi((l) => l.redeem(sha('code-3a'), user))).toBeNull();
    expect(await asApi((l) => l.redeem(sha('code-3b'), user))).toEqual(account);
  });

  it('REQ-461: linking again moves the Slack user; links list and unlink per user', async () => {
    const first = await newUser();
    const second = await newUser();
    const account = slackUser();
    await asApi((l) => l.offerCode(sha('code-4a'), account, soon()));
    await asApi((l) => l.redeem(sha('code-4a'), first));
    await asApi((l) => l.offerCode(sha('code-4b'), account, soon()));
    await asApi((l) => l.redeem(sha('code-4b'), second));
    expect(await asApi((l) => l.userFor(account))).toBe(second);
    expect(await asApi((l) => l.linksOf(first))).toEqual([]);
    const links = await asApi((l) => l.linksOf(second));
    expect(links.map(({ teamId, userId }) => ({ teamId, userId }))).toEqual([account]);
    expect(links[0]?.linkedAt).toBeInstanceOf(Date);
    expect(await asApi((l) => l.unlink(first, account))).toBe(false);
    expect(await asApi((l) => l.unlink(second, account))).toBe(true);
    expect(await asApi((l) => l.userFor(account))).toBeNull();
  });

  it('REQ-461: deleting the Relay user removes their links', async () => {
    const user = await newUser();
    const account = slackUser();
    await asApi((l) => l.offerCode(sha('code-5'), account, soon()));
    await asApi((l) => l.redeem(sha('code-5'), user));
    await db.pool.query('DELETE FROM users WHERE id = $1', [user]);
    expect(await asApi((l) => l.userFor(account))).toBeNull();
  });

  it('REQ-461: the api login sees no link or code outside its workspace', async () => {
    const user = await newUser();
    const account = slackUser();
    await asApi((l) => l.offerCode(sha('code-6'), account, soon()));
    // Another workspace's session hides the rows even from a repository naming the default one.
    expect(await asApi((l) => l.redeem(sha('code-6'), user), 'ws_other')).toBeNull();
    await asApi((l) => l.redeem(sha('code-6'), user));
    expect(await asApi((l) => l.userFor(account), 'ws_other')).toBeNull();
    expect(await asApi((l) => l.userFor(account))).toBe(user);
  });

  it('REQ-461: ids that are not Slack ids are refused by the table', async () => {
    await expect(
      asApi((l) => l.offerCode(sha('code-7'), { teamId: 'T1', userId: '<!channel>' }, soon())),
    ).rejects.toMatchObject({ code: '23514' });
  });
});
