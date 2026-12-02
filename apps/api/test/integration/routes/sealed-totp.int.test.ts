import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLocalKekSealer, kekId } from '@relay/clients';
import {
  createAuditRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { createArgon2Hasher } from '../../../src/lib/password.js';
import { TOTP_STEP_SECONDS, totpAt } from '../../../src/lib/totp.js';
import { createTotpVault, type TotpVault } from '../../../src/lib/totp-vault.js';
import { resealTotpSecrets } from '../../../src/services/totp-reseal-service.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';
import { base32Decode } from '../../support/base32.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

const PASSWORD = 'correct horse battery staple';
const OLD_KEK = randomBytes(32);
const NEW_KEK = randomBytes(32);
const ENV = { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true', RELAY_SECRETS: 'true' };
const step = (): number => Math.floor(Date.now() / 1000 / TOTP_STEP_SECONDS);

describe('sealed TOTP secrets (REQ-276)', () => {
  let tdb: TestDatabase;
  let seq = 0;
  beforeAll(async () => {
    tdb = await createTestDatabase();
  });
  afterAll(async () => {
    await tdb.drop();
  });

  async function api(kek: Buffer, previous?: Buffer): Promise<ApiHarness> {
    return startApi({
      database: tdb,
      env: {
        ...ENV,
        RELAY_SECRETS_KEK: kek.toString('base64'),
        ...(previous === undefined
          ? {}
          : { RELAY_SECRETS_KEK_PREVIOUS: previous.toString('base64') }),
      },
    });
  }

  async function user(
    h: ApiHarness,
    vault: TotpVault,
  ): Promise<{ email: string; secret: Buffer; id: string }> {
    seq += 1;
    const email = `sealed${String(seq)}@example.com`;
    const res = await createUserAdminService({
      uow: createUnitOfWork(h.db, (ex) => ({
        users: createUserRepository(ex),
        audit: createAuditRepository(ex),
      })),
      hasher: createArgon2Hasher(),
      totp: vault,
    }).create({
      email,
      displayName: null,
      password: PASSWORD,
      orgId: DEFAULT_ORG_ID,
      orgRole: 'member',
      workspaceId: DEFAULT_WORKSPACE_ID,
      workspaceRole: 'viewer',
    });
    if (!res.ok) throw new Error(res.error.message);
    return { email, secret: base32Decode(res.value.totpSecretBase32), id: res.value.userId };
  }

  const login = (h: ApiHarness, email: string, secret: Buffer, at = step()) =>
    h.app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: { 'x-relay-csrf': '1', 'content-type': 'application/json' },
      payload: JSON.stringify({ email, password: PASSWORD, code: totpAt(secret, at) }),
    });

  const row = (h: ApiHarness, id: string) =>
    h.db
      .selectFrom('user_credentials')
      .select(['totp_secret', 'totp_sealed', 'totp_kek_id'])
      .where('user_id', '=', id)
      .executeTakeFirstOrThrow();

  it('REQ-276: with a KEK the secret is stored sealed under it, opens at sign-in, and never sits raw', async () => {
    const h = await api(OLD_KEK);
    try {
      const u = await user(h, createTotpVault(createLocalKekSealer(OLD_KEK)));
      const stored = await row(h, u.id);
      expect(stored.totp_secret).toBeNull();
      expect(stored.totp_kek_id).toBe(kekId(OLD_KEK));
      expect(stored.totp_sealed?.includes(u.secret)).toBe(false);
      expect((await login(h, u.email, u.secret)).statusCode).toBe(200);
    } finally {
      await h.close();
    }
  });

  it('REQ-276: a sealed secret without its KEK is a 503 for the operator, not a failed attempt', async () => {
    const h0 = await api(OLD_KEK);
    const u = await user(h0, createTotpVault(createLocalKekSealer(OLD_KEK)));
    await h0.close();
    const h = await api(NEW_KEK);
    try {
      const res = await login(h, u.email, u.secret);
      expect(res.statusCode).toBe(503);
      expect(JSON.parse(res.body)).toMatchObject({ error: { code: 'secrets_unavailable' } });
      // The audit trail shows it, as a refusal for that user.
      await expect
        .poll(async () =>
          (
            await h.db
              .selectFrom('audit_events')
              .select(['outcome', 'target_id', 'summary'])
              .where('area', '=', 'auth')
              .where('target_id', '=', u.id)
              .execute()
          ).map((r) => [r.outcome, JSON.stringify(r.summary).includes('secrets_unavailable')]),
        )
        .toEqual([['failure', true]]);
    } finally {
      await h.close();
    }
  });

  it('REQ-276: the rewrap seals raw secrets and moves sealed ones to the current KEK, and sign-in keeps working', async () => {
    const h0 = await api(OLD_KEK);
    const raw = await user(h0, createTotpVault(null));
    const old = await user(h0, createTotpVault(createLocalKekSealer(OLD_KEK)));
    await h0.close();
    const h = await api(NEW_KEK, OLD_KEK);
    try {
      expect((await row(h, raw.id)).totp_secret).not.toBeNull();
      const sealer = createLocalKekSealer(NEW_KEK, [OLD_KEK]);
      const report = await resealTotpSecrets({
        uow: createUnitOfWork(h.db, (ex) => ({ users: createUserRepository(ex) })),
        vault: createTotpVault(sealer),
        currentKekId: sealer.currentKekId,
      });
      expect(report.failed).toEqual([]);
      expect(report.remaining).toBe(0);
      expect(report.sealed).toBeGreaterThanOrEqual(1);
      expect(report.resealed).toBeGreaterThanOrEqual(1);
      for (const u of [raw, old]) {
        const stored = await row(h, u.id);
        expect(stored.totp_secret).toBeNull();
        expect(stored.totp_kek_id).toBe(kekId(NEW_KEK));
      }
      // A second run has nothing left to do.
      const again = await resealTotpSecrets({
        uow: createUnitOfWork(h.db, (ex) => ({ users: createUserRepository(ex) })),
        vault: createTotpVault(sealer),
        currentKekId: sealer.currentKekId,
      });
      expect(again).toEqual({ sealed: 0, resealed: 0, failed: [], remaining: 0 });
      expect((await login(h, raw.email, raw.secret)).statusCode).toBe(200);
      expect((await login(h, old.email, old.secret)).statusCode).toBe(200);
    } finally {
      await h.close();
    }
  });
});
