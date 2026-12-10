import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAccountRepository, createDb, createPool, type AccountRepository } from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let apiPool: pg.Pool;
let ownerPool: pg.Pool;
let account: AccountRepository;
const API_LOGIN = `relay_api_acct_${randomBytes(4).toString('hex')}`;
const API_PASSWORD = randomBytes(12).toString('hex');
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA';
const OTHER_HASH = '$argon2id$v=19$m=19456,t=2,p=1$b3RoZXJzYWx0$b3RoZXJoYXNob3RoZXJoYXNo';

const pool = (url: string) =>
  createPool(
    {
      connectionString: url,
      max: 2,
      applicationName: 'relay-api:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );

async function newUser(opts: { password?: boolean } = {}): Promise<string> {
  const id = `usr_${randomUUID()}`;
  await ownerPool.query('INSERT INTO users (id, email) VALUES ($1, $2)', [id, `${id}@example.com`]);
  if (opts.password !== false) {
    await ownerPool.query(
      'INSERT INTO user_credentials (user_id, password_hash, totp_secret) VALUES ($1, $2, NULL)',
      [id, HASH],
    );
  }
  return id;
}

async function newOrg(owners: readonly string[], name = 'Acme'): Promise<string> {
  const id = `org_${randomUUID().slice(0, 8)}`;
  await ownerPool.query('INSERT INTO organizations (id, name) VALUES ($1, $2)', [id, name]);
  for (const u of owners) {
    await ownerPool.query(
      `INSERT INTO org_memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`,
      [u, id],
    );
  }
  return id;
}

const storedHash = async (id: string): Promise<string | undefined> =>
  (
    await ownerPool.query<{ password_hash: string }>(
      'SELECT password_hash FROM user_credentials WHERE user_id = $1',
      [id],
    )
  ).rows[0]?.password_hash;

beforeAll(async () => {
  db = await createTestDatabase();
  ownerPool = pool(db.url);
  await db.pool.query(
    `CREATE ROLE ${API_LOGIN} LOGIN PASSWORD '${API_PASSWORD}' IN ROLE relay_api`,
  );
  const url = new URL(db.url);
  url.username = API_LOGIN;
  url.password = API_PASSWORD;
  apiPool = pool(url.toString());
  // As the api role, so the grants are part of what's tested.
  account = createAccountRepository(createDb(apiPool));
});
afterAll(async () => {
  await apiPool.end();
  await ownerPool.end();
  await db.pool.query(`DROP ROLE IF EXISTS ${API_LOGIN}`);
  await db.drop();
});

describe('account repository (REQ-726, D-2132)', () => {
  it('REQ-726: the profile reads the password state and TOTP state, never for a disabled user', async () => {
    const id = await newUser();
    const p = await account.profile(id);
    expect(p).toMatchObject({ id, passwordHash: HASH, totpEnabled: false, emailVerified: false });
    const none = await newUser({ password: false });
    expect((await account.profile(none))?.passwordHash).toBeNull();
    await ownerPool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [id]);
    expect(await account.profile(id)).toBeNull();
  });

  it('REQ-726: a password changes only while the stored hash is the one checked', async () => {
    const id = await newUser();
    expect(await account.setPassword(id, OTHER_HASH, OTHER_HASH)).toBe(false);
    expect(await storedHash(id)).toBe(HASH);
    expect(await account.setPassword(id, HASH, OTHER_HASH)).toBe(true);
    expect(await storedHash(id)).toBe(OTHER_HASH);
    // The first change won; a second one fenced on the old hash loses.
    expect(await account.setPassword(id, HASH, HASH)).toBe(false);
    // Only an argon2id hash is ever stored.
    expect(await account.setPassword(id, OTHER_HASH, 'plaintext')).toBe(false);
    expect(await storedHash(id)).toBe(OTHER_HASH);
  });

  it('REQ-726: a first password goes only on an active account that has none', async () => {
    const id = await newUser({ password: false });
    expect(await account.setPassword(id, null, HASH)).toBe(true);
    expect(await storedHash(id)).toBe(HASH);
    expect(await account.setPassword(id, null, OTHER_HASH)).toBe(false);
    expect(await storedHash(id)).toBe(HASH);
    const off = await newUser({ password: false });
    await ownerPool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [off]);
    expect(await account.setPassword(off, null, HASH)).toBe(false);
    expect(await account.setPassword(`usr_${randomUUID()}`, null, HASH)).toBe(false);
  });

  it('REQ-726: the api role cannot write a password hash or an email itself', async () => {
    const id = await newUser();
    await expect(
      apiPool.query('UPDATE user_credentials SET password_hash = $2 WHERE user_id = $1', [
        id,
        OTHER_HASH,
      ]),
    ).rejects.toThrow(/permission denied/);
    await expect(
      apiPool.query(`UPDATE users SET email = 'x@example.com' WHERE id = $1`, [id]),
    ).rejects.toThrow(/permission denied/);
    expect(await account.rename(id, 'Ada')).toBe(true);
    expect((await account.profile(id))?.displayName).toBe('Ada');
  });

  it('REQ-726: sole ownership is read across every org, not just the served one', async () => {
    const me = await newUser();
    const other = await newUser();
    const mine = await newOrg([me], 'Mine');
    await newOrg([me, other], 'Shared');
    const member = await newOrg([other], 'Theirs');
    await ownerPool.query(
      `INSERT INTO org_memberships (user_id, org_id, role) VALUES ($1, $2, 'member')`,
      [me, member],
    );
    expect(await account.soleOwnerOf(me)).toEqual([{ orgId: mine, name: 'Mine' }]);
  });

  it('REQ-726: ending other sessions keeps the one that asked', async () => {
    const id = await newUser();
    const ids = [`ses_${randomUUID()}`, `ses_${randomUUID()}`, `ses_${randomUUID()}`];
    for (const s of ids) {
      await ownerPool.query(
        `INSERT INTO sessions (id, token_sha256, user_id, method, expires_at)
         VALUES ($1, $2, $3, 'local', now() + interval '1 hour')`,
        [s, randomBytes(32), id],
      );
    }
    expect(await account.endOtherSessions(id, ids[0] ?? '')).toBe(2);
    const left = await ownerPool.query<{ id: string }>(
      'SELECT id FROM sessions WHERE user_id = $1',
      [id],
    );
    expect(left.rows.map((r) => r.id)).toEqual([ids[0]]);
  });

  it('REQ-726: identities list the provider email when the link stored one', async () => {
    const id = await newUser();
    await ownerPool.query(
      `INSERT INTO user_identities (issuer, subject, user_id, email)
       VALUES ('https://accounts.google.com', $1, $2, 'me@gmail.com')`,
      [randomUUID(), id],
    );
    expect(await account.identities(id)).toMatchObject([
      { issuer: 'https://accounts.google.com', email: 'me@gmail.com' },
    ]);
  });

  it('REQ-722: a link goes only while the account keeps another way to sign in', async () => {
    const link = (user: string, issuer: string) =>
      ownerPool.query(
        'INSERT INTO user_identities (issuer, subject, user_id) VALUES ($1, $2, $3)',
        [issuer, randomUUID(), user],
      );
    const google = 'https://accounts.google.com';
    const github = 'https://github.com';
    const withPassword = await newUser();
    await link(withPassword, google);
    expect(await account.unlinkIdentity(withPassword, google)).toBe('unlinked');
    expect(await account.unlinkIdentity(withPassword, google)).toBe('not_linked');

    const providerOnly = await newUser({ password: false });
    await link(providerOnly, google);
    await link(providerOnly, github);
    // Two unlinks at once: the user row lock lets one through and the other sees the last link.
    const both = await Promise.all([
      account.unlinkIdentity(providerOnly, google),
      account.unlinkIdentity(providerOnly, github),
    ]);
    expect([...both].sort()).toEqual(['last_method', 'unlinked']);
    const left = await ownerPool.query('SELECT 1 FROM user_identities WHERE user_id = $1', [
      providerOnly,
    ]);
    expect(left.rowCount).toBe(1);
    // The api role can't delete a link itself.
    await expect(
      apiPool.query('DELETE FROM user_identities WHERE user_id = $1', [providerOnly]),
    ).rejects.toThrow(/permission denied/);
  });
});

describe('account repository for emailed links (REQ-721, REQ-723, D-2136)', () => {
  it('REQ-721: marking an address verified keeps the first time, and an unknown user is false', async () => {
    const id = await newUser();
    const first = new Date('2026-12-01T00:00:00Z');
    expect(await account.markEmailVerified(id)).toBe(true);
    await ownerPool.query('UPDATE users SET email_verified_at = $2 WHERE id = $1', [id, first]);
    expect(await account.markEmailVerified(id)).toBe(true);
    const row = await ownerPool.query<{ email_verified_at: Date }>(
      'SELECT email_verified_at FROM users WHERE id = $1',
      [id],
    );
    expect(row.rows[0]?.email_verified_at.toISOString()).toBe(first.toISOString());
    expect(await account.markEmailVerified(`usr_${randomUUID()}`)).toBe(false);
  });

  it("REQ-723: ending all sessions ends only that user's", async () => {
    const id = await newUser();
    const other = await newUser();
    for (const user of [id, id, other]) {
      await ownerPool.query(
        `INSERT INTO sessions (id, token_sha256, user_id, method, expires_at)
         VALUES ($1, $2, $3, 'local', now() + interval '1 hour')`,
        [`ses_${randomUUID()}`, randomBytes(32), user],
      );
    }
    expect(await account.endAllSessions(id)).toBe(2);
    const left = await ownerPool.query<{ user_id: string }>(
      'SELECT user_id FROM sessions WHERE user_id = ANY($1)',
      [[id, other]],
    );
    expect(left.rows.map((r) => r.user_id)).toEqual([other]);
  });

  it('REQ-721: the api role can mark an address verified but still not change the email', async () => {
    const id = await newUser();
    await expect(
      apiPool.query("UPDATE users SET email = 'x@example.com' WHERE id = $1", [id]),
    ).rejects.toThrow(/permission denied/);
  });
});

describe('account repository deleting an account (REQ-726, D-2138)', () => {
  it("REQ-726: an account goes with its links and memberships, unless it is an org's only owner", async () => {
    const id = await newUser();
    const solo = await newOrg([id]);
    expect(await account.deleteAccount(id)).toBe('sole_owner');
    const other = await newUser();
    await ownerPool.query(
      `INSERT INTO org_memberships (user_id, org_id, role) VALUES ($1, $2, 'owner')`,
      [other, solo],
    );
    await ownerPool.query(
      `INSERT INTO user_identities (issuer, subject, user_id) VALUES ('https://github.com', $1, $1)`,
      [id],
    );
    expect(await account.deleteAccount(id)).toBe('deleted');
    const left = await ownerPool.query(
      `SELECT (SELECT count(*) FROM users WHERE id = $1)::int AS users,
              (SELECT count(*) FROM user_identities WHERE user_id = $1)::int AS links,
              (SELECT count(*) FROM org_memberships WHERE user_id = $1)::int AS memberships`,
      [id],
    );
    expect(left.rows[0]).toEqual({ users: 0, links: 0, memberships: 0 });
    expect(await account.deleteAccount(id)).toBe('not_found');
  });

  it('REQ-726: the two owners of an org deleting at once leave one of them', async () => {
    const a = await newUser();
    const b = await newUser();
    const org = await newOrg([a, b]);
    const outcomes = await Promise.all([account.deleteAccount(a), account.deleteAccount(b)]);
    expect([...outcomes].sort()).toEqual(['deleted', 'sole_owner']);
    const owners = await ownerPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM org_memberships WHERE org_id = $1 AND role = 'owner'`,
      [org],
    );
    expect(owners.rows[0]?.n).toBe(1);
  });

  it("REQ-726: a workspace's only owner stays, and the keep-owner trigger never fires", async () => {
    const a = await newUser();
    const b = await newUser();
    const org = await newOrg([a, b]);
    const ws = `ws_${randomUUID().slice(0, 8)}`;
    await ownerPool.query('INSERT INTO workspaces (id, org_id, name) VALUES ($1, $2, $1)', [
      ws,
      org,
    ]);
    await ownerPool.query(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'editor')`,
      [ws, a, b],
    );
    expect(await account.deleteAccount(a)).toBe('sole_owner');
    expect(await account.deleteAccount(b)).toBe('deleted');
  });

  it('REQ-726: two owners of one workspace deleting at once leave one of them', async () => {
    const a = await newUser();
    const b = await newUser();
    const c = await newUser();
    const org = await newOrg([a, b, c]);
    const ws = `ws_${randomUUID().slice(0, 8)}`;
    await ownerPool.query('INSERT INTO workspaces (id, org_id, name) VALUES ($1, $2, $1)', [
      ws,
      org,
    ]);
    await ownerPool.query(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'owner')`,
      [ws, a, b],
    );
    const outcomes = await Promise.all([account.deleteAccount(a), account.deleteAccount(b)]);
    expect([...outcomes].sort()).toEqual(['deleted', 'sole_owner']);
    const owners = await ownerPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM workspace_memberships WHERE workspace_id = $1 AND role = 'owner'`,
      [ws],
    );
    expect(owners.rows[0]?.n).toBe(1);
  });

  it('REQ-726: a membership change holding a workspace lock answers busy, never a trigger error', async () => {
    const a = await newUser();
    const b = await newUser();
    const org = await newOrg([a, b]);
    const ws = `ws_${randomUUID().slice(0, 8)}`;
    await ownerPool.query('INSERT INTO workspaces (id, org_id, name) VALUES ($1, $2, $1)', [
      ws,
      org,
    ]);
    // The membership arrives after the function's first read: a row lock that still lets the
    // join's key-share check through holds the function at its user lock meanwhile.
    const rowHolder = await db.pool.connect();
    const lockHolder = await db.pool.connect();
    try {
      await rowHolder.query('BEGIN');
      await rowHolder.query('SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE', [a]);
      const pending = account.deleteAccount(a);
      await new Promise((r) => setTimeout(r, 200));
      await ownerPool.query(
        `INSERT INTO workspace_memberships (workspace_id, user_id, role)
         VALUES ($1, $2, 'owner'), ($1, $3, 'owner')`,
        [ws, a, b],
      );
      await lockHolder.query('BEGIN');
      await lockHolder.query(
        `SELECT pg_advisory_xact_lock(hashtextextended('relay.members:' || $1::text, 0))`,
        [ws],
      );
      await rowHolder.query('COMMIT');
      expect(await pending).toBe('busy');
      await lockHolder.query('COMMIT');
      expect(await account.deleteAccount(a)).toBe('deleted');
    } finally {
      rowHolder.release();
      lockHolder.release();
    }
  });

  it('REQ-726: the api role still cannot delete a user itself', async () => {
    const id = await newUser();
    await expect(apiPool.query('DELETE FROM users WHERE id = $1', [id])).rejects.toThrow(
      /permission denied/,
    );
  });
});

describe('account repository signing up (REQ-720, D-2200)', () => {
  const HASHED = HASH;
  const signUp = (email: string, org: boolean, slug = `p-${randomUUID().slice(0, 8)}`) => {
    const userId = `usr_${randomUUID()}`;
    return {
      userId,
      run: () =>
        account.signUp({
          userId,
          email,
          displayName: 'Ada',
          passwordHash: HASHED,
          org: org
            ? {
                id: `org_${randomUUID().slice(0, 8)}`,
                name: 'Ada',
                slug,
                workspaceId: `ws_${randomUUID().slice(0, 8)}`,
              }
            : null,
        }),
    };
  };

  it('REQ-720: the api role creates an unverified account with a personal org it owns', async () => {
    const email = `${randomUUID().slice(0, 8)}@example.com`;
    const s = signUp(email, true);
    expect(await s.run()).toBe('created');
    const row = await ownerPool.query<{ verified: Date | null; personal: boolean; hash: string }>(
      `SELECT u.email_verified_at AS verified, o.personal, c.password_hash AS hash
         FROM users u JOIN user_credentials c ON c.user_id = u.id
         JOIN org_memberships m ON m.user_id = u.id AND m.role = 'owner'
         JOIN organizations o ON o.id = m.org_id WHERE u.id = $1`,
      [s.userId],
    );
    expect(row.rows).toEqual([{ verified: null, personal: true, hash: HASHED }]);
  });

  it('REQ-720: a taken email or org slug writes nothing at all', async () => {
    const email = `${randomUUID().slice(0, 8)}@example.com`;
    const first = signUp(email, true);
    expect(await first.run()).toBe('created');
    const again = signUp(email.toUpperCase(), true);
    expect(await again.run()).toBe('email_taken');
    const slug = `taken-${randomUUID().slice(0, 8)}`;
    expect(await signUp(`${randomUUID().slice(0, 8)}@example.com`, true, slug).run()).toBe(
      'created',
    );
    const clash = signUp(`${randomUUID().slice(0, 8)}@example.com`, true, slug);
    expect(await clash.run()).toBe('slug_taken');
    const left = await ownerPool.query(
      `SELECT (SELECT count(*) FROM users WHERE id = ANY($1))::int AS users,
              (SELECT count(*) FROM user_credentials WHERE user_id = ANY($1))::int AS creds`,
      [[again.userId, clash.userId]],
    );
    expect(left.rows[0]).toEqual({ users: 0, creds: 0 });
  });

  it('REQ-720: a slug clash inside one transaction rolls back only that try, and the next one commits', async () => {
    const slug = `clash-${randomUUID().slice(0, 8)}`;
    expect(await signUp(`${randomUUID().slice(0, 8)}@example.com`, true, slug).run()).toBe(
      'created',
    );
    const email = `${randomUUID().slice(0, 8)}@example.com`;
    const userId = `usr_${randomUUID()}`;
    const org = (s: string) => ({
      id: `org_${randomUUID().slice(0, 8)}`,
      name: 'Ada',
      slug: s,
      workspaceId: `ws_${randomUUID().slice(0, 8)}`,
    });
    const outcomes = await createDb(apiPool)
      .transaction()
      .execute(async (trx) => {
        const repo = createAccountRepository(trx);
        const base = { userId, email, displayName: 'Ada', passwordHash: HASHED };
        return [
          await repo.signUp({ ...base, org: org(slug) }),
          await repo.signUp({ ...base, org: org(`${slug}-b`) }),
        ];
      });
    expect(outcomes).toEqual(['slug_taken', 'created']);
    const orgs = await ownerPool.query<{ slug: string }>(
      `SELECT o.slug FROM org_memberships m JOIN organizations o ON o.id = m.org_id WHERE m.user_id = $1`,
      [userId],
    );
    expect(orgs.rows).toEqual([{ slug: `${slug}-b` }]);
  });

  it('REQ-720: from an invite there is no org, and only an argon2id hash is taken', async () => {
    const s = signUp(`${randomUUID().slice(0, 8)}@example.com`, false);
    expect(await s.run()).toBe('created');
    const orgs = await ownerPool.query('SELECT 1 FROM org_memberships WHERE user_id = $1', [
      s.userId,
    ]);
    expect(orgs.rowCount).toBe(0);
    await expect(
      account.signUp({
        userId: `usr_${randomUUID()}`,
        email: `${randomUUID().slice(0, 8)}@example.com`,
        displayName: 'x',
        passwordHash: 'plain',
        org: null,
      }),
    ).rejects.toThrow(/argon2id/);
  });
});

describe('account repository signing up with a provider (REQ-720, REQ-722, D-2202)', () => {
  const ISSUER = 'https://accounts.google.com';
  const newOrg = (slug = `p-${randomUUID().slice(0, 8)}`) => ({
    id: `org_${randomUUID().slice(0, 8)}`,
    name: 'Ada',
    slug,
    workspaceId: `ws_${randomUUID().slice(0, 8)}`,
  });
  const run = (
    email: string,
    subject: string,
    org: ReturnType<typeof newOrg> | null = newOrg(),
    userId = `usr_${randomUUID()}`,
  ) =>
    account
      .signUpWithProvider({ userId, email, displayName: 'Ada', issuer: ISSUER, subject, org })
      .then((outcome) => ({ outcome, userId }));

  it('REQ-720, REQ-722: makes a verified account with no password, linked, with a personal org', async () => {
    const email = `${randomUUID().slice(0, 8)}@example.com`;
    const subject = randomUUID();
    const { outcome, userId } = await run(email.toUpperCase(), subject);
    expect(outcome).toBe('created');
    const row = await ownerPool.query<{
      verified: boolean;
      email: string;
      creds: number;
      link: string;
      personal: boolean;
    }>(
      `SELECT u.email_verified_at IS NOT NULL AS verified, u.email,
              (SELECT count(*) FROM user_credentials c WHERE c.user_id = u.id)::int AS creds,
              i.email AS link, o.personal
         FROM users u JOIN user_identities i ON i.user_id = u.id
         JOIN org_memberships m ON m.user_id = u.id AND m.role = 'owner'
         JOIN organizations o ON o.id = m.org_id
        WHERE u.id = $1 AND i.issuer = $2 AND i.subject = $3`,
      [userId, ISSUER, subject],
    );
    expect(row.rows).toEqual([{ verified: true, email, creds: 0, link: email, personal: true }]);
  });

  it('REQ-720, REQ-722: a taken email, slug or provider account writes nothing at all', async () => {
    const email = `${randomUUID().slice(0, 8)}@example.com`;
    const subject = randomUUID();
    expect((await run(email, subject)).outcome).toBe('created');
    const sameEmail = await run(email, randomUUID());
    expect(sameEmail.outcome).toBe('email_taken');
    const sameSubject = await run(`${randomUUID().slice(0, 8)}@example.com`, subject);
    expect(sameSubject.outcome).toBe('identity_taken');
    const slug = `taken-${randomUUID().slice(0, 8)}`;
    expect(
      (await run(`${randomUUID().slice(0, 8)}@example.com`, randomUUID(), newOrg(slug))).outcome,
    ).toBe('created');
    const sameSlug = await run(
      `${randomUUID().slice(0, 8)}@example.com`,
      randomUUID(),
      newOrg(slug),
    );
    expect(sameSlug.outcome).toBe('slug_taken');
    const ids = [sameEmail.userId, sameSubject.userId, sameSlug.userId];
    const left = await ownerPool.query(
      `SELECT (SELECT count(*) FROM users WHERE id = ANY($1))::int AS users,
              (SELECT count(*) FROM user_identities WHERE user_id = ANY($1))::int AS links`,
      [ids],
    );
    expect(left.rows[0]).toEqual({ users: 0, links: 0 });
  });

  it('REQ-720: from an invite there is no org', async () => {
    const { outcome, userId } = await run(
      `${randomUUID().slice(0, 8)}@example.com`,
      randomUUID(),
      null,
    );
    expect(outcome).toBe('created');
    const orgs = await ownerPool.query('SELECT 1 FROM org_memberships WHERE user_id = $1', [
      userId,
    ]);
    expect(orgs.rowCount).toBe(0);
  });
});
