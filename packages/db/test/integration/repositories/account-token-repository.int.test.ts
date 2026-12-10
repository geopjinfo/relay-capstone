import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type AccountTokenPurpose,
  type AccountTokenRepository,
  createAccountTokenRepository,
  createDb,
  createPool,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let apiPool: pg.Pool;
let tokens: AccountTokenRepository;
const API_LOGIN = `relay_api_login_${randomBytes(4).toString('hex')}`;
const API_PASSWORD = randomBytes(12).toString('hex');

const sha = (s: string): Buffer => createHash('sha256').update(s).digest();
const USED = { ok: false, reason: 'token_used' };
const EXPIRED = { ok: false, reason: 'token_expired' };
const INVALID = { ok: false, reason: 'token_invalid' };

function issue(
  purpose: AccountTokenPurpose,
  subject: string,
  raw: string,
  email = 'a@example.com',
) {
  return tokens.issue({
    id: `atk_${randomUUID()}`,
    purpose,
    tokenSha256: sha(raw),
    subject,
    email,
    ttlSeconds: 3_600,
  });
}

async function expire(raw: string, agoSeconds: number): Promise<void> {
  await db.pool.query(
    `UPDATE account_tokens
        SET created_at = now() - make_interval(secs => $2 + 60),
            expires_at = now() - make_interval(secs => $2)
      WHERE token_sha256 = $1`,
    [sha(raw), agoSeconds],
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
      max: 4,
      applicationName: 'relay-api:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  // As the api role, so the grants are part of what's tested.
  tokens = createAccountTokenRepository(createDb(apiPool));
});
afterAll(async () => {
  await apiPool.end();
  await db.pool.query(`DROP ROLE IF EXISTS ${API_LOGIN}`);
  await db.drop();
});

describe('account tokens', () => {
  it('REQ-721: a token is stored as its SHA-256 only and spends once', async () => {
    const raw = randomBytes(32).toString('base64url');
    const issued = await issue('verify_email', 'usr_1', raw, 'Ann@Example.com');
    expect(issued.retired).toBe(0);
    const stored = await db.pool.query<{ token_sha256: Buffer }>(
      'SELECT token_sha256 FROM account_tokens WHERE id = $1',
      [issued.id],
    );
    expect(stored.rows[0]?.token_sha256.equals(sha(raw))).toBe(true);
    expect(await tokens.spend(sha(raw), 'verify_email')).toEqual({
      ok: true,
      token: { id: issued.id, purpose: 'verify_email', subject: 'usr_1', email: 'Ann@Example.com' },
    });
    expect(await tokens.spend(sha(raw), 'verify_email')).toEqual(USED);
    expect(await tokens.spend(sha('never issued'), 'verify_email')).toEqual(INVALID);
  });

  it('REQ-721: of many issues for one subject at once, only the last stays live', async () => {
    const raws = Array.from({ length: 6 }, () => randomBytes(32).toString('base64url'));
    await Promise.all(raws.map((raw) => issue('reset_password', 'usr_burst', raw)));
    const live = await db.pool.query(
      `SELECT 1 FROM account_tokens
        WHERE purpose = 'reset_password' AND subject = 'usr_burst' AND used_at IS NULL`,
    );
    expect(live.rowCount).toBe(1);
  });

  it('REQ-721: of many spends of one token at once, exactly one wins', async () => {
    const raw = randomBytes(32).toString('base64url');
    await issue('reset_password', 'usr_race', raw);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => tokens.spend(sha(raw), 'reset_password')),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual(Array.from({ length: 7 }, () => USED));
  });

  it('REQ-721: a token spends only for its own purpose', async () => {
    const raw = randomBytes(32).toString('base64url');
    await issue('reset_password', 'usr_p', raw);
    expect(await tokens.spend(sha(raw), 'verify_email')).toEqual(INVALID);
    expect(await tokens.spend(sha(raw), 'invite')).toEqual(INVALID);
    expect((await tokens.spend(sha(raw), 'reset_password')).ok).toBe(true);
  });

  it('REQ-721: an expired token does not spend', async () => {
    const raw = randomBytes(32).toString('base64url');
    await issue('verify_email', 'usr_exp', raw);
    await expire(raw, 1);
    expect(await tokens.spend(sha(raw), 'verify_email')).toEqual(EXPIRED);
  });

  it('REQ-721: a new token retires the older live ones for the same purpose and subject', async () => {
    const first = randomBytes(32).toString('base64url');
    const second = randomBytes(32).toString('base64url');
    const other = randomBytes(32).toString('base64url');
    await issue('reset_password', 'usr_new', first);
    await issue('verify_email', 'usr_new', other);
    const issued = await issue('reset_password', 'usr_new', second);
    expect(issued.retired).toBe(1);
    expect(await tokens.spend(sha(first), 'reset_password')).toEqual(USED);
    expect((await tokens.spend(sha(second), 'reset_password')).ok).toBe(true);
    // Another purpose for the same person is left alone.
    expect((await tokens.spend(sha(other), 'verify_email')).ok).toBe(true);
  });

  it('REQ-721: retiring an invite subject kills its live link', async () => {
    const raw = randomBytes(32).toString('base64url');
    await issue('invite', 'inv_1', raw);
    expect(await tokens.retire('invite', 'inv_1')).toBe(1);
    expect(await tokens.spend(sha(raw), 'invite')).toEqual(USED);
    expect(await tokens.retire('invite', 'inv_1')).toBe(0);
  });

  it('REQ-721: resends are counted per subject and per address in any case', async () => {
    await issue('verify_email', 'usr_c1', randomBytes(32).toString('base64url'), 'Box@x.io');
    await issue('verify_email', 'usr_c2', randomBytes(32).toString('base64url'), 'box@X.io');
    await issue('verify_email', 'usr_c1', randomBytes(32).toString('base64url'), 'box@x.io');
    expect(await tokens.issuedSince('verify_email', { subject: 'usr_c1' }, 600)).toBe(2);
    expect(await tokens.issuedSince('verify_email', { email: 'BOX@x.io' }, 600)).toBe(3);
    expect(await tokens.issuedSince('reset_password', { email: 'box@x.io' }, 600)).toBe(0);
  });

  it('REQ-721: the sweep deletes only tokens expired past the grace', async () => {
    const old = randomBytes(32).toString('base64url');
    const recent = randomBytes(32).toString('base64url');
    await issue('verify_email', 'usr_sw', old);
    await issue('reset_password', 'usr_sw', recent);
    await expire(old, 10 * 86_400);
    await expire(recent, 60);
    expect(await tokens.sweep(86_400, 100)).toBe(1);
    const left = await db.pool.query('SELECT 1 FROM account_tokens WHERE token_sha256 = $1', [
      sha(recent),
    ]);
    expect(left.rowCount).toBe(1);
  });

  it("REQ-721: the api can't rewrite a token's hash, subject or expiry", async () => {
    for (const col of ["token_sha256 = '\\x00'", "subject = 'usr_x'", 'expires_at = now()']) {
      await expect(apiPool.query(`UPDATE account_tokens SET ${col}`)).rejects.toThrow(
        /permission denied/,
      );
    }
  });
});
