import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createSessionRepository,
  createUserRepository,
  DEFAULT_ORG_ID,
  type SessionRepository,
  type UserRepository,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let pool: pg.Pool;
let users: UserRepository;
let sessions: SessionRepository;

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
      totpSecret: randomBytes(20),
      orgId: DEFAULT_ORG_ID,
      orgRole: 'member',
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
});
afterAll(async () => {
  await pool.end();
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
    expect(found?.totpSecret).toHaveLength(20);
    expect(await users.findLoginCandidate('nobody@example.com')).toBeNull();
    const m = await db.pool.query('SELECT org_id, role FROM org_memberships WHERE user_id = $1', [
      id,
    ]);
    expect(m.rows).toEqual([{ org_id: DEFAULT_ORG_ID, role: 'member' }]);
    // The same email in another case is the same person.
    await expect(newUser('OPS@example.com')).rejects.toThrow();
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
    expect(await sessions.deleteByToken(sha(token))).toBe(true);
    expect(await sessions.deleteByToken(sha(token))).toBe(false);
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
