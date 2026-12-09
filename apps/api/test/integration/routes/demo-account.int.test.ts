import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthMethods, SessionView } from '@relay/contract';
import {
  createAccessRepository,
  createAuditRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import type { WorkspaceRole } from '@relay/contract';
import { createArgon2Hasher } from '../../../src/lib/password.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

const PASSWORD = 'correct horse battery staple';
const DEMO_EMAIL = 'grader@example.com';
const JSON_CSRF = { 'x-relay-csrf': '1', 'content-type': 'application/json' };

describe('hosted trial demo account (REQ-652)', () => {
  let h: ApiHarness;
  const ids = new Map<string, string>();

  async function user(email: string, workspaceRole: WorkspaceRole): Promise<string> {
    const admin = createUserAdminService({
      uow: createUnitOfWork(h.db, (ex) => ({
        users: createUserRepository(ex),
        audit: createAuditRepository(ex),
      })),
      hasher: createArgon2Hasher(),
    });
    const res = await admin.create({
      email,
      displayName: null,
      password: PASSWORD,
      orgId: DEFAULT_ORG_ID,
      orgRole: 'member',
      workspaceId: DEFAULT_WORKSPACE_ID,
      workspaceRole,
    });
    if (!res.ok) throw new Error(res.error.message);
    return res.value.userId;
  }

  const setRole = (userId: string, role: WorkspaceRole) =>
    createAccessRepository(h.db, DEFAULT_SCOPE).setRole(userId, role);

  const login = (body: unknown, remoteAddress = '203.0.113.10') =>
    h.app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: JSON_CSRF,
      payload: JSON.stringify(body),
      remoteAddress,
    });

  beforeAll(async () => {
    h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_LOCAL_LOGIN: 'true',
        RELAY_DEMO_ACCOUNT: 'true',
        RELAY_DEMO_ACCOUNT_EMAIL: DEMO_EMAIL,
      },
    });
    // A real owner, so the demo account can be raised to owner and lowered again.
    await user('owner@example.com', 'owner');
    ids.set(DEMO_EMAIL, await user(DEMO_EMAIL, 'editor'));
    ids.set('ops@example.com', await user('ops@example.com', 'editor'));
  });
  afterAll(() => h.close());

  it('REQ-652: the demo account signs in on its password alone, and sign-in methods name it', async () => {
    const methods = await h.app.inject({ method: 'GET', url: '/auth/methods' });
    expect(AuthMethods.parse(JSON.parse(methods.body))).toEqual({
      local: true,
      oidc: false,
      demo_account: { email: DEMO_EMAIL },
    });
    const res = await login({ email: 'Grader@Example.com', password: PASSWORD });
    expect(res.statusCode).toBe(200);
    expect(res.headers['set-cookie']).toBeDefined();
    const session = SessionView.parse(JSON.parse(res.body));
    expect(session.user.email).toBe(DEMO_EMAIL);
    expect(session.workspace_role).toBe('editor');
    // The sign-in is audited as one that skipped the code, so a reader can tell it apart.
    const rows = await h.db
      .selectFrom('audit_events')
      .select(['action', 'target_id', 'summary'])
      .where('area', '=', 'auth')
      .where('action', '=', 'login')
      .where('target_id', '=', ids.get(DEMO_EMAIL) ?? '')
      .execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.summary).toMatchObject({ method: 'local', mfa: 'demo_account' });
  });

  it('REQ-652: every other account still needs its code', async () => {
    const res = await login({ email: 'ops@example.com', password: PASSWORD });
    expect(res.statusCode).toBe(401);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('REQ-652: a wrong password on the demo account is refused like any other', async () => {
    const res = await login({ email: DEMO_EMAIL, password: 'wrong' }, '203.0.113.20');
    expect(res.statusCode).toBe(401);
  });

  it('REQ-652: raised above editor, the demo account is refused, and allowed again once lowered', async () => {
    const id = ids.get(DEMO_EMAIL) ?? '';
    for (const role of ['admin', 'owner'] as const) {
      await setRole(id, role);
      const res = await login({ email: DEMO_EMAIL, password: PASSWORD }, '203.0.113.30');
      expect(res.statusCode).toBe(401);
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    await setRole(id, 'viewer');
    expect(
      (await login({ email: DEMO_EMAIL, password: PASSWORD }, '203.0.113.31')).statusCode,
    ).toBe(200);
    await setRole(id, 'editor');
  });

  it("REQ-652: one address's failures lock only that address out of the demo account", async () => {
    const attacker = '198.51.100.7';
    for (let i = 0; i < 5; i += 1) {
      expect((await login({ email: DEMO_EMAIL, password: 'wrong' }, attacker)).statusCode).toBe(
        401,
      );
    }
    const locked = await login({ email: DEMO_EMAIL, password: PASSWORD }, attacker);
    expect(locked.statusCode).toBe(429);
    const grader = await login({ email: DEMO_EMAIL, password: PASSWORD }, '192.0.2.44');
    expect(grader.statusCode).toBe(200);
  });
});
