import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import { z } from 'zod';
import {
  createAuditRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_WORKSPACE_ID,
  type WorkspaceRole,
} from '@relay/db';
import { createArgon2Hasher } from '../../../src/lib/password.js';
import { TOTP_STEP_SECONDS, totpAt } from '../../../src/lib/totp.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

const PASSWORD = 'correct horse battery staple';
const JSON_CSRF = { 'x-relay-csrf': '1', 'content-type': 'application/json' };
const step = (): number => Math.floor(Date.now() / 1000 / TOTP_STEP_SECONDS);
const accountRef = (email: string): string =>
  createHash('sha256').update(email.toLowerCase()).digest('hex').slice(0, 16);

const EventLine = z.object({
  security_event: z.string().optional(),
  reason: z.string().optional(),
});

describe('auth audit rows and the role 403 event (production, local login on)', () => {
  const lines: string[] = [];
  let h: ApiHarness;
  let seq = 0;
  beforeAll(async () => {
    h = await startApi({
      env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' },
      logger: pino({ level: 'info' }, { write: (line: string) => lines.push(line) }),
    });
  });
  afterAll(() => h.close());

  async function user(role: WorkspaceRole): Promise<{ email: string; secret: Buffer; id: string }> {
    seq += 1;
    const email = `audit${String(seq)}@example.com`;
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
      workspaceRole: role,
    });
    if (!res.ok) throw new Error(res.error.message);
    const row = await h.db
      .selectFrom('user_credentials')
      .select('totp_secret')
      .where('user_id', '=', res.value.userId)
      .executeTakeFirstOrThrow();
    return { email, secret: row.totp_secret, id: res.value.userId };
  }

  const login = (body: unknown) =>
    h.app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: JSON_CSRF,
      payload: JSON.stringify(body),
    });

  const authRows = () =>
    h.db.selectFrom('audit_events').selectAll().where('area', '=', 'auth').orderBy('id').execute();
  /** Refusal rows land just after their answer (D-303), so wait for the count. */
  const until = async (count: number) => {
    await expect
      .poll(async () => (await authRows()).length, { timeout: 5_000 })
      .toBeGreaterThanOrEqual(count);
    return authRows();
  };

  it('REQ-215: sign-in, failures, the lock and logout each leave one auth row; no email is stored', async () => {
    const before = (await authRows()).length;
    const u = await user('owner');
    const wrong = await login({ email: u.email, password: 'wrong', code: '000000' });
    expect(wrong.statusCode).toBe(401);
    await until(before + 1);
    const ok = await login({ email: u.email, password: PASSWORD, code: totpAt(u.secret, step()) });
    expect(ok.statusCode).toBe(200);
    const cookie = String(ok.headers['set-cookie']).split(';')[0] ?? '';
    const out = await h.app.inject({
      method: 'POST',
      url: '/auth/logout',
      headers: { cookie, 'x-relay-csrf': '1' },
    });
    expect(out.statusCode).toBe(204);
    const rows = (await until(before + 3)).slice(before);
    expect(
      rows.map((r) => [r.action, r.outcome, r.actor_type, r.actor_id, r.channel, r.target_id]),
    ).toEqual([
      ['login', 'failure', 'system', null, 'console', u.id],
      ['login', 'success', 'user', u.id, 'console', u.id],
      ['logout', 'success', 'user', u.id, 'console', expect.stringMatching(/^ses_/)],
    ]);
    expect(rows[0]?.summary).toEqual({
      method: 'local',
      reason: 'wrong_password',
      account_ref: accountRef(u.email),
    });
    expect(rows[1]?.summary).toEqual({ method: 'local', session_id: rows[2]?.target_id });
    expect(rows[1]?.request_id).toBe(ok.headers['x-request-id']);
    expect(rows.every((r) => r.workspace_id === DEFAULT_WORKSPACE_ID)).toBe(true);

    // A sign-in clears the count, so five more failures lock the account, and that row says so;
    // the attempt after it is denied.
    for (let i = 1; i <= 5; i += 1) {
      await login({ email: u.email, password: 'x', code: '000000' });
      await until(before + 3 + i);
    }
    await login({ email: u.email, password: PASSWORD, code: totpAt(u.secret, step()) });
    const tail = (await until(before + 9)).slice(before + 3);
    expect(tail.map((r) => r.outcome)).toEqual([
      'failure',
      'failure',
      'failure',
      'failure',
      'failure',
      'denied',
    ]);
    expect(tail[3]?.summary).not.toHaveProperty('locked');
    expect(tail[4]?.summary).toMatchObject({ locked: true });
    expect(tail[5]?.summary).toEqual({
      method: 'local',
      reason: 'locked',
      account_ref: accountRef(u.email),
    });
    expect(JSON.stringify(await authRows())).not.toContain('@example.com');
  });

  it('REQ-215: an unknown email is recorded by its hash only, and logout of no session writes nothing', async () => {
    const before = (await authRows()).length;
    expect(
      (await login({ email: 'ghost@example.com', password: 'x', code: '000000' })).statusCode,
    ).toBe(401);
    const out = await h.app.inject({
      method: 'POST',
      url: '/auth/logout',
      headers: { 'x-relay-csrf': '1' },
    });
    expect(out.statusCode).toBe(204);
    const rows = (await until(before + 1)).slice(before);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      outcome: 'failure',
      target_id: null,
      summary: {
        method: 'local',
        reason: 'unknown_email',
        account_ref: accountRef('ghost@example.com'),
      },
    });
  });

  it('REQ-216: a signed-in role refused a route is a session_forbidden event naming the action, not an audit row', async () => {
    const v = await user('viewer');
    const ok = await login({ email: v.email, password: PASSWORD, code: totpAt(v.secret, step()) });
    const cookie = String(ok.headers['set-cookie']).split(';')[0] ?? '';
    const before = (await authRows()).length;
    const mark = lines.length;
    const res = await h.app.inject({
      method: 'POST',
      url: '/workflows',
      headers: { cookie, ...JSON_CSRF },
      payload: JSON.stringify({ name: 'nope' }),
    });
    expect(res.statusCode).toBe(403);
    const events = lines
      .slice(mark)
      .map((l) => EventLine.parse(JSON.parse(l)))
      .filter((e) => e.security_event !== undefined);
    expect(events.map((e) => e.security_event)).toEqual(['session_forbidden']);
    expect(events[0]?.reason).toMatch(/^role:workflows:/);
    expect(await authRows()).toHaveLength(before);
  });
});
