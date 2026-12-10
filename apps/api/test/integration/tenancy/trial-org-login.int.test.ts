import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WORKSPACE_HEADER } from '@relay/contract';
import {
  createAuditRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { createArgon2Hasher } from '../../../src/lib/password.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-719 (D-2196): the shared demo account as a member of an ordinary org on a multi-mode api
// that connects as relay_api, so the password-only check goes through the owner's function.
const ORG = 'org_trial';
const WS = 'ws_trial';
const PASSWORD = 'correct horse battery staple';
const DEMO_EMAIL = 'grader@example.com';
const ENV = {
  RELAY_PROFILE: 'production',
  RELAY_TENANCY: 'multi',
  RELAY_DEMO_TOKEN: '',
  RELAY_DEMO_TOKEN_DISABLED: 'true',
  RELAY_LOCAL_LOGIN: 'true',
  RELAY_DEMO_ACCOUNT: 'true',
  RELAY_DEMO_ACCOUNT_EMAIL: DEMO_EMAIL,
};
let owner: ApiHarness;
let h: ApiHarness;
let demoId = '';
let address = 0;

const login = () =>
  h.app.inject({
    method: 'POST',
    url: '/auth/login',
    headers: { 'x-relay-csrf': '1', 'content-type': 'application/json' },
    payload: JSON.stringify({ email: DEMO_EMAIL, password: PASSWORD }),
    // Each sign-in from its own address, so no earlier refusal counts toward a lockout.
    remoteAddress: `203.0.113.${String(++address)}`,
  });

const cookieOf = (res: Awaited<ReturnType<typeof login>>): string => {
  const raw = res.headers['set-cookie'];
  const first = (Array.isArray(raw) ? raw[0] : raw)?.split(';')[0];
  if (first === undefined) throw new Error('no session cookie');
  return first;
};

describe('demo account in the trial org on a multi-mode api (REQ-719)', () => {
  beforeAll(async () => {
    setTenancyMode('multi');
    owner = await startApi({ env: ENV });
    await owner.db.insertInto('organizations').values({ id: ORG, name: 'Relay demo' }).execute();
    await owner.db
      .insertInto('workspaces')
      .values({ id: WS, org_id: ORG, name: 'Relay demo' })
      .execute();
    const made = await createUserAdminService({
      uow: createUnitOfWork(owner.db, (ex) => ({
        users: createUserRepository(ex),
        audit: createAuditRepository(ex, { workspaceId: WS }),
      })),
      hasher: createArgon2Hasher(),
    }).create({
      email: DEMO_EMAIL,
      displayName: 'Demo account',
      password: PASSWORD,
      orgId: ORG,
      orgRole: 'member',
      workspaceId: WS,
      workspaceRole: 'editor',
    });
    if (!made.ok) throw new Error(made.error.message);
    demoId = made.value.userId;
    const name = `relay_trial_${randomBytes(5).toString('hex')}`;
    const secret = randomBytes(16).toString('hex');
    await owner.tdb.pool.query(`CREATE ROLE ${name} LOGIN PASSWORD '${secret}' IN ROLE relay_api`);
    const url = new URL(owner.tdb.url);
    url.username = name;
    url.password = secret;
    h = await startApi({
      database: owner.tdb,
      purgeLogin: false,
      env: { ...ENV, DATABASE_URL: url.toString() },
    });
  });
  afterAll(async () => {
    setTenancyMode('single');
    await h.close();
    await owner.close();
  });

  it('REQ-719: an editor of the trial org signs in on its password alone and acts only in that workspace', async () => {
    const res = await login();
    expect(res.statusCode, res.body).toBe(200);
    const headers = { cookie: cookieOf(res), 'x-relay-csrf': '1' };
    const own = await h.app.inject({
      url: '/workflows',
      headers: { ...headers, [WORKSPACE_HEADER]: WS },
    });
    expect(own.statusCode, own.body).toBe(200);
    const other = await h.app.inject({
      url: '/workflows',
      headers: { ...headers, [WORKSPACE_HEADER]: DEFAULT_WORKSPACE_ID },
    });
    expect(other.statusCode).toBe(404);
  });

  it('REQ-719: an admin role in any workspace or org turns the password-only path off', async () => {
    const raise = [
      `UPDATE workspace_memberships SET role = 'admin' WHERE user_id = $1`,
      `UPDATE org_memberships SET role = 'owner' WHERE user_id = $1`,
    ];
    const lower = [
      `UPDATE workspace_memberships SET role = 'editor' WHERE user_id = $1`,
      `UPDATE org_memberships SET role = 'member' WHERE user_id = $1`,
    ];
    for (const [i, up] of raise.entries()) {
      await owner.tdb.pool.query(up, [demoId]);
      const refused = await login();
      expect(refused.statusCode).toBe(401);
      expect(refused.headers['set-cookie']).toBeUndefined();
      await owner.tdb.pool.query(lower[i] ?? '', [demoId]);
    }
    expect((await login()).statusCode).toBe(200);
  });

  it('REQ-719: with no workspace membership left, the password-only path is off', async () => {
    await owner.tdb.pool.query(`DELETE FROM workspace_memberships WHERE user_id = $1`, [demoId]);
    expect((await login()).statusCode).toBe(401);
  });
});
