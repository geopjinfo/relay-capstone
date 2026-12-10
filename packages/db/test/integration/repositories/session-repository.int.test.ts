import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createSessionRepository,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_WORKSPACE_ID,
  type SessionRepository,
  type UserRepository,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let pool: pg.Pool;
let users: UserRepository;
let sessions: SessionRepository;
let apiPool: pg.Pool;
const API_LOGIN = `relay_api_login_${randomBytes(4).toString('hex')}`;
const API_PASSWORD = randomBytes(12).toString('hex');

const sha = (s: string): Buffer => createHash('sha256').update(s).digest();
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA';

async function newUser(email: string): Promise<string> {
  const id = `usr_${randomUUID()}`;
  expect(
    await users.createLocal({
      id,
      email,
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

async function newSession(userId: string, token: string, hours = 12) {
  return sessions.create({
    id: `ses_${randomUUID()}`,
    tokenSha256: sha(token),
    userId,
    method: 'local',
    expiresAt: new Date(Date.now() + hours * 3_600_000),
    userAgent: 'test',
  });
}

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
  users = createUserRepository(createDb(pool));
  sessions = createSessionRepository(createDb(pool));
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
  await pool.end();
  await db.pool.query(`DROP ROLE IF EXISTS ${API_LOGIN}`);
  await db.drop();
});

describe('users and credentials', () => {
  it('REQ-211: a local user is found by email in any case, with credentials and membership', async () => {
    const id = await newUser('Ops@Example.com');
    const found = await users.findLoginCandidate('ops@EXAMPLE.com');
    expect(found).toMatchObject({
      id,
      email: 'Ops@Example.com',
      passwordHash: HASH,
      totpLastStep: 0,
    });
    expect(found?.totp?.kind).toBe('raw');
    expect(found?.totp?.kind === 'raw' ? found.totp.secret.length : 0).toBe(20);
    expect(await users.findLoginCandidate('nobody@example.com')).toBeNull();
    const m = await db.pool.query('SELECT org_id, role FROM org_memberships WHERE user_id = $1', [
      id,
    ]);
    expect(m.rows).toEqual([{ org_id: DEFAULT_ORG_ID, role: 'member' }]);
    // The same email in another case is the same person.
    expect(
      await users.createLocal({
        id: `usr_${randomUUID()}`,
        email: 'OPS@example.com',
        displayName: null,
        passwordHash: HASH,
        totp: { kind: 'raw', secret: randomBytes(20) },
        orgId: DEFAULT_ORG_ID,
        orgRole: 'member',
        workspaceId: DEFAULT_WORKSPACE_ID,
        workspaceRole: 'viewer',
      }),
    ).toBe('email_taken');
  });

  it('REQ-211: a TOTP step is accepted once, and never an older one', async () => {
    const id = await newUser('steps@example.com');
    expect(await users.acceptTotpStep(id, 100)).toBe(true);
    expect(await users.acceptTotpStep(id, 100)).toBe(false);
    expect(await users.acceptTotpStep(id, 99)).toBe(false);
    expect(await users.acceptTotpStep(id, 101)).toBe(true);
    expect((await users.findLoginCandidate('steps@example.com'))?.totpLastStep).toBe(101);
  });

  it('REQ-211: the table refuses a non-argon2id hash and a TOTP secret of the wrong size', async () => {
    const id = await newUser('shape@example.com');
    await expect(
      db.pool.query(`UPDATE user_credentials SET password_hash = 'plain' WHERE user_id = $1`, [id]),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      db.pool.query(`UPDATE user_credentials SET totp_secret = '\\x00' WHERE user_id = $1`, [id]),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('REQ-276: a TOTP secret is stored raw or sealed, never both, and only the owner can change its form', async () => {
    const id = await newUser('sealed@example.com');
    const [raw] = (await users.totpSecrets()).filter((t) => t.userId === id);
    expect(raw?.totp.kind).toBe('raw');
    if (raw?.totp.kind !== 'raw') throw new Error('expected a raw secret');
    const sealed = { kind: 'sealed', sealed: randomBytes(49), kekId: '0123456789abcdef' } as const;
    // A stale expectation changes nothing.
    expect(await users.storeTotp(id, { kind: 'raw', secret: randomBytes(20) }, sealed)).toBe(false);
    expect(await users.storeTotp(id, raw.totp, sealed)).toBe(true);
    const found = await users.findLoginCandidate('sealed@example.com');
    expect(found?.totp).toEqual(sealed);
    // Both forms, a sealed value without its KEK, or one of the wrong size are refused. Neither
    // is allowed since 0146: a multi-mode account may have TOTP off (REQ-725, D-2130).
    for (const set of [
      `totp_secret = '\\x${'00'.repeat(20)}'`,
      'totp_kek_id = NULL',
      `totp_sealed = '\\x00'`,
      `totp_kek_id = 'not-hex'`,
    ]) {
      await expect(
        db.pool.query(`UPDATE user_credentials SET ${set} WHERE user_id = $1`, [id]),
        set,
      ).rejects.toMatchObject({ code: '23514' });
    }
    // The api's role may record a TOTP step, nothing else about the secret.
    await expect(
      apiPool.query('UPDATE user_credentials SET totp_kek_id = $2 WHERE user_id = $1', [
        id,
        'fedcba9876543210',
      ]),
    ).rejects.toMatchObject({ code: '42501' });
  });
});

describe('OIDC identities', () => {
  const ISS = 'https://idp.example.com';

  it('REQ-211: an SSO-only user has no local credentials and is found by email and by link', async () => {
    const id = `usr_${randomUUID()}`;
    expect(
      await users.createSsoOnly({
        id,
        email: 'Sso@Example.com',
        displayName: 'Sso',
        orgId: DEFAULT_ORG_ID,
        orgRole: 'member',
        workspaceId: DEFAULT_WORKSPACE_ID,
        workspaceRole: 'viewer',
      }),
    ).toBe('created');
    expect(await users.findLoginCandidate('sso@example.com')).toBeNull();
    expect(await users.findByEmail('SSO@example.COM')).toMatchObject({ id, hasLocalLogin: false });
    expect(await users.findByIdentity(ISS, 'sub-1')).toBeNull();
    expect(await users.linkIdentity(id, ISS, 'sub-1')).toBe(true);
    expect(await users.findByIdentity(ISS, 'sub-1')).toMatchObject({
      id,
      email: 'Sso@Example.com',
    });
    // The same issuer's other account can't attach itself, and an account links once.
    expect(await users.linkIdentity(id, ISS, 'sub-2')).toBe(false);
    const other = await newUser('other-sso@example.com');
    expect((await users.findByEmail('other-sso@example.com'))?.hasLocalLogin).toBe(true);
    expect(await users.linkIdentity(other, ISS, 'sub-1')).toBe(false);
    // Another issuer is a separate link.
    expect(await users.linkIdentity(id, 'https://other.example.com', 'sub-1')).toBe(true);
    expect(
      await users.createSsoOnly({
        id: `usr_${randomUUID()}`,
        email: 'sso@example.com',
        displayName: null,
        orgId: DEFAULT_ORG_ID,
        orgRole: 'member',
        workspaceId: DEFAULT_WORKSPACE_ID,
        workspaceRole: 'viewer',
      }),
    ).toBe('email_taken');
  });

  it('REQ-211: deleting a user deletes their links', async () => {
    const id = await newUser('linked-gone@example.com');
    expect(await users.linkIdentity(id, ISS, 'gone')).toBe(true);
    await db.pool.query('DELETE FROM users WHERE id = $1', [id]);
    expect(await users.findByIdentity(ISS, 'gone')).toBeNull();
  });
});

describe('sessions', () => {
  it('REQ-211: an active session is found by its token hash, with its user', async () => {
    const uid = await newUser('s1@example.com');
    const token = randomBytes(32).toString('base64url');
    const made = await newSession(uid, token);
    const found = await sessions.findActive(sha(token), 1_800);
    expect(found?.session.id).toBe(made.id);
    expect(found?.user).toMatchObject({ id: uid, email: 's1@example.com' });
    expect(await sessions.findActive(sha('other'), 1_800)).toBeNull();
    const row = await db.pool.query('SELECT token_sha256 FROM sessions WHERE id = $1', [made.id]);
    // Only the hash is stored.
    expect(JSON.stringify(row.rows)).not.toContain(token);
  });

  it('REQ-211: idle, absolute expiry and a disabled user each end a session', async () => {
    const uid = await newUser('s2@example.com');
    const idle = randomBytes(32).toString('base64url');
    const idleS = await newSession(uid, idle);
    await db.pool.query(
      `UPDATE sessions SET last_seen_at = now() - interval '31 minutes' WHERE id = $1`,
      [idleS.id],
    );
    expect(await sessions.findActive(sha(idle), 1_800)).toBeNull();
    expect(await sessions.findActive(sha(idle), 3_600)).not.toBeNull();

    const old = randomBytes(32).toString('base64url');
    const oldS = await newSession(uid, old);
    await db.pool.query(
      `UPDATE sessions SET created_at = now() - interval '2 days', expires_at = now() - interval '1 second' WHERE id = $1`,
      [oldS.id],
    );
    expect(await sessions.findActive(sha(old), 1_800)).toBeNull();

    const live = randomBytes(32).toString('base64url');
    await newSession(uid, live);
    expect(await sessions.findActive(sha(live), 1_800)).not.toBeNull();
    await db.pool.query('UPDATE users SET disabled_at = now() WHERE id = $1', [uid]);
    expect(await sessions.findActive(sha(live), 1_800)).toBeNull();
  });

  it('REQ-211: touch is debounced, and deleting by token ends the session once', async () => {
    const uid = await newUser('s3@example.com');
    const token = randomBytes(32).toString('base64url');
    const s = await newSession(uid, token);
    expect(await sessions.touch(s.id, 60)).toBe(false);
    await db.pool.query(
      `UPDATE sessions SET last_seen_at = now() - interval '2 minutes' WHERE id = $1`,
      [s.id],
    );
    expect(await sessions.touch(s.id, 60)).toBe(true);
    expect(await sessions.deleteByToken(sha(token))).toEqual({ sessionId: s.id, userId: uid });
    expect(await sessions.deleteByToken(sha(token))).toBeNull();
    expect(await sessions.findActive(sha(token), 1_800)).toBeNull();
  });

  it('REQ-211: deleting a user deletes their sessions and credentials', async () => {
    const uid = await newUser('s4@example.com');
    await newSession(uid, randomBytes(32).toString('base64url'));
    await db.pool.query('DELETE FROM users WHERE id = $1', [uid]);
    const left = await db.pool.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM sessions WHERE user_id = $1)::int
            + (SELECT count(*) FROM user_credentials WHERE user_id = $1)::int AS n`,
      [uid],
    );
    expect(left.rows[0]?.n).toBe(0);
  });
});

describe('as the relay_api role', () => {
  // The grants in 0007 are column-level; this runs every call the api makes through a real
  // LOGIN member of relay_api, so a missing grant fails here and not first in a deployment.
  it('REQ-211: every login and session call the api makes works under its own grants', async () => {
    const uid = await newUser('api-role@example.com');
    const apiUsers = createUserRepository(createDb(apiPool));
    const apiSessions = createSessionRepository(createDb(apiPool));
    expect((await apiUsers.findLoginCandidate('api-role@example.com'))?.id).toBe(uid);
    expect((await apiUsers.get(uid))?.id).toBe(uid);
    expect(await apiUsers.acceptTotpStep(uid, 7)).toBe(true);
    expect((await apiUsers.findByEmail('API-ROLE@example.com'))?.id).toBe(uid);
    expect(await apiUsers.linkIdentity(uid, 'https://idp.example.com', 'api-role')).toBe(true);
    expect((await apiUsers.findByIdentity('https://idp.example.com', 'api-role'))?.id).toBe(uid);
    const token = randomBytes(32).toString('base64url');
    const made = await apiSessions.create({
      id: `ses_${randomUUID()}`,
      tokenSha256: sha(token),
      userId: uid,
      method: 'local',
      expiresAt: new Date(Date.now() + 3_600_000),
      userAgent: null,
    });
    expect((await apiSessions.findActive(sha(token), 1_800))?.session.id).toBe(made.id);
    await db.pool.query(
      `UPDATE sessions SET last_seen_at = now() - interval '2 minutes' WHERE id = $1`,
      [made.id],
    );
    expect(await apiSessions.touch(made.id, 60)).toBe(true);
    expect(await apiSessions.deleteByToken(sha(token))).toEqual({
      sessionId: made.id,
      userId: uid,
    });
    // Creating users stays with the operator tool, which connects as the owner.
    await expect(
      createUserRepository(createDb(apiPool)).createLocal({
        id: `usr_${randomUUID()}`,
        email: 'denied@example.com',
        displayName: null,
        passwordHash: HASH,
        totp: { kind: 'raw', secret: randomBytes(20) },
        orgId: DEFAULT_ORG_ID,
        orgRole: 'member',
        workspaceId: DEFAULT_WORKSPACE_ID,
        workspaceRole: 'viewer',
      }),
    ).rejects.toMatchObject({ code: '42501' });
  });
});
