import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createTotpRepository,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_WORKSPACE_ID,
  type TotpRepository,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let apiPool: pg.Pool;
let ownerPool: pg.Pool;
let totp: TotpRepository;
const API_LOGIN = `relay_api_totp_${randomBytes(4).toString('hex')}`;
const API_PASSWORD = randomBytes(12).toString('hex');
const HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA';

async function newUser(org = DEFAULT_ORG_ID): Promise<string> {
  const id = `usr_${randomUUID()}`;
  const users = createUserRepository(createDb(ownerPool));
  expect(
    await users.createLocal({
      id,
      email: `${id}@example.com`,
      displayName: null,
      passwordHash: HASH,
      totp: { kind: 'raw', secret: randomBytes(20) },
      orgId: org,
      orgRole: 'member',
      workspaceId: DEFAULT_WORKSPACE_ID,
      workspaceRole: 'viewer',
    }),
  ).toBe('created');
  // Out of the shared default workspace, so each test decides who shares an org with whom.
  await ownerPool.query('DELETE FROM workspace_memberships WHERE user_id = $1', [id]);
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
  totp = createTotpRepository(createDb(apiPool));
});
afterAll(async () => {
  await apiPool.end();
  await ownerPool.end();
  await db.pool.query(`DROP ROLE IF EXISTS ${API_LOGIN}`);
  await db.drop();
});

const raw = (): { kind: 'raw'; secret: Buffer } => ({ kind: 'raw', secret: randomBytes(20) });

/** Turns the user's TOTP off as the owner, so the tests start from a sign-up's state. */
async function withoutTotp(): Promise<string> {
  const id = await newUser(await soloOrg());
  await ownerPool.query(
    'UPDATE user_credentials SET totp_secret = NULL, totp_sealed = NULL, totp_kek_id = NULL WHERE user_id = $1',
    [id],
  );
  return id;
}

async function soloOrg(): Promise<string> {
  const id = `org_${randomUUID().slice(0, 8)}`;
  await ownerPool.query('INSERT INTO organizations (id, name) VALUES ($1, $1)', [id]);
  return id;
}

describe('TOTP set-up (REQ-725, D-2130)', () => {
  it('REQ-725: a set-up waits apart from the credentials and a later one replaces it', async () => {
    const id = await withoutTotp();
    const first = raw();
    const expires = await totp.begin(id, first, 600);
    expect(expires.getTime()).toBeGreaterThan(Date.now() + 590_000);
    expect(await totp.pending(id)).toMatchObject({ totp: first, expired: false });
    expect((await totp.state(id))?.totp).toBeNull();
    const second = raw();
    await totp.begin(id, second, 600);
    expect((await totp.pending(id))?.totp).toEqual(second);
    expect(await totp.abandon(id)).toBe(true);
    expect(await totp.pending(id)).toBeNull();
    expect(await totp.abandon(id)).toBe(false);
  });

  it('REQ-725: enable only fills an empty slot and records the confirming step', async () => {
    const id = await withoutTotp();
    const secret = raw();
    expect(await totp.enable(id, secret, 1234)).toBe(true);
    expect(await totp.state(id)).toMatchObject({ totp: secret, lastStep: 1234 });
    // A second confirm racing the first can't swap the secret.
    expect(await totp.enable(id, raw(), 1235)).toBe(false);
    expect((await totp.state(id))?.totp).toEqual(secret);
  });

  it('REQ-725: disable is fenced on the secret it read and on an unused step', async () => {
    const id = await withoutTotp();
    const secret = raw();
    await totp.enable(id, secret, 10);
    expect(await totp.disable(id, raw(), 11)).toBe(false);
    // The confirming step, or an older one, can't turn it off.
    expect(await totp.disable(id, secret, 10)).toBe(false);
    expect(await totp.disable(id, secret, 11)).toBe(true);
    expect(await totp.state(id)).toMatchObject({ totp: null, lastStep: 11 });
    expect(await totp.disable(id, secret, 12)).toBe(false);
  });

  it('REQ-725: lapsed set-ups are swept an hour after they lapse', async () => {
    const id = await withoutTotp();
    await totp.begin(id, raw(), 600);
    expect(await totp.sweep(50)).toBe(0);
    await ownerPool.query(
      `UPDATE totp_enrolments SET created_at = now() - interval '3 hours',
         expires_at = now() - interval '2 hours' WHERE user_id = $1`,
      [id],
    );
    expect(await totp.sweep(50)).toBeGreaterThanOrEqual(1);
    expect(await totp.pending(id)).toBeNull();
  });

  it('REQ-725: a user without credentials has no TOTP state', async () => {
    const id = `usr_${randomUUID()}`;
    await ownerPool.query('INSERT INTO users (id, email) VALUES ($1, $2)', [
      id,
      `${id}@example.com`,
    ]);
    expect(await totp.state(id)).toBeNull();
  });

  it('REQ-725: a shared org is seen across orgs the api role cannot read (D-V3-6)', async () => {
    const org = await soloOrg();
    const id = await newUser(org);
    expect(await totp.inSharedOrg(id)).toBe(false);
    await newUser(org);
    expect(await totp.inSharedOrg(id)).toBe(true);
  });

  it('REQ-725: a workspace member added by invite shares the org too, and a TOTP-less local account must enrol', async () => {
    const org = await soloOrg();
    const ws = `ws_${randomUUID().slice(0, 8)}`;
    await ownerPool.query('INSERT INTO workspaces (id, org_id, name) VALUES ($1, $2, $1)', [
      ws,
      org,
    ]);
    const owner = await withoutTotp();
    await ownerPool.query('UPDATE org_memberships SET org_id = $2 WHERE user_id = $1', [
      owner,
      org,
    ]);
    expect(await totp.inSharedOrg(owner)).toBe(false);
    expect(await totp.mustEnrol(owner)).toBe(false);
    // Invite acceptance adds only a workspace membership.
    const guest = `usr_${randomUUID()}`;
    await ownerPool.query('INSERT INTO users (id, email) VALUES ($1, $2)', [
      guest,
      `${guest}@example.com`,
    ]);
    await ownerPool.query(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'editor')`,
      [ws, guest],
    );
    expect(await totp.inSharedOrg(owner)).toBe(true);
    expect(await totp.inSharedOrg(guest)).toBe(true);
    expect(await totp.mustEnrol(owner)).toBe(true);
    // No password, no Relay TOTP to ask for: the provider covers it.
    expect(await totp.mustEnrol(guest)).toBe(false);
  });

  it('REQ-725: credentials never hold both forms, and a set-up holds exactly one', async () => {
    const id = await withoutTotp();
    await expect(
      ownerPool.query(
        `UPDATE user_credentials SET totp_secret = $2, totp_sealed = $3, totp_kek_id = $4 WHERE user_id = $1`,
        [id, randomBytes(20), randomBytes(49), '0123456789abcdef'],
      ),
    ).rejects.toThrow(/user_credentials_totp_at_most_one_form/);
    await expect(
      ownerPool.query(
        `INSERT INTO totp_enrolments (user_id, expires_at) VALUES ($1, now() + interval '1 minute')`,
        [id],
      ),
    ).rejects.toThrow(/check constraint/);
  });
});
