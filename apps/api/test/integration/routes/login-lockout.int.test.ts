import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import { z } from 'zod';
import { ErrorBody } from '@relay/contract';
import {
  createApiKeyRepository,
  createAuditRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { createArgon2Hasher } from '../../../src/lib/password.js';
import { TOTP_STEP_SECONDS, totpAt } from '../../../src/lib/totp.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const PASSWORD = 'correct horse battery staple';
const JSON_CSRF = { 'x-relay-csrf': '1', 'content-type': 'application/json' };
const step = (): number => Math.floor(Date.now() / 1000 / TOTP_STEP_SECONDS);
const accountRef = (email: string): string =>
  createHash('sha256').update(email.toLowerCase()).digest('hex').slice(0, 16);

const EventLine = z.object({
  security_event: z.string().optional(),
  reason: z.string().optional(),
  user_id: z.string().optional(),
  api_key_id: z.string().optional(),
  account_ref: z.string().optional(),
  client_ip: z.string().optional(),
  request_id: z.string().optional(),
  level: z.number().optional(),
});
type EventLine = z.infer<typeof EventLine>;

function harness(env: Record<string, string>) {
  const lines: string[] = [];
  let h: ApiHarness;
  let seq = 0;
  const events = (): EventLine[] =>
    lines
      .map((l): EventLine => EventLine.parse(JSON.parse(l)))
      .filter((l) => typeof l.security_event === 'string');
  return {
    lines,
    events,
    get h() {
      return h;
    },
    async start() {
      h = await startApi({
        env,
        logger: pino({ level: 'info' }, { write: (line: string) => lines.push(line) }),
      });
    },
    async user(): Promise<{ email: string; secret: Buffer; id: string }> {
      seq += 1;
      const email = `lock${String(seq)}@example.com`;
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
        workspaceRole: 'owner',
      });
      if (!res.ok) throw new Error(res.error.message);
      const row = await h.db
        .selectFrom('user_credentials')
        .select('totp_secret')
        .where('user_id', '=', res.value.userId)
        .executeTakeFirstOrThrow();
      return { email, secret: row.totp_secret, id: res.value.userId };
    },
    login(body: unknown) {
      return h.app.inject({
        method: 'POST',
        url: '/auth/login',
        headers: JSON_CSRF,
        payload: JSON.stringify(body),
      });
    },
  };
}

describe('login lockout and rate limit (production, RELAY_LOCAL_LOGIN on)', () => {
  const t = harness({ RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' });
  beforeAll(() => t.start());
  afterAll(() => t.h.close());

  it('REQ-216: five failures lock the account; then even the right password and code get 429', async () => {
    const u = await t.user();
    for (let i = 0; i < 5; i += 1) {
      const res = await t.login({ email: u.email, password: 'wrong', code: '000000' });
      expect(res.statusCode).toBe(401);
    }
    const res = await t.login({
      email: u.email,
      password: PASSWORD,
      code: totpAt(u.secret, step()),
    });
    expect(res.statusCode).toBe(429);
    expect(ErrorBody.parse(JSON.parse(res.body)).error).toEqual({
      code: 'rate_limited',
      message: 'Too many sign-in attempts. Try again later.',
    });
    const retry = Number(res.headers['retry-after']);
    expect(retry).toBeGreaterThan(890);
    expect(retry).toBeLessThanOrEqual(900);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['set-cookie']).toBeUndefined();

    const mine = t.events().filter((e) => e.account_ref === accountRef(u.email));
    expect(mine.map((e) => [e.security_event, e.reason])).toEqual([
      ...Array.from({ length: 5 }, () => ['login_failed', 'wrong_password']),
      ['login_locked', 'max_failures'],
      ['login_throttled', 'locked'],
    ]);
    // warn, with the request id, the client address and the user id; never the email or password.
    for (const e of mine) {
      expect(e.level).toBe(40);
      expect(e.request_id).toEqual(expect.any(String));
      expect(e.client_ip).toBe('127.0.0.1');
    }
    expect(mine[0]?.user_id).toBe(u.id);
    const all = t.lines.join('\n');
    expect(all).not.toContain(u.email);
    expect(all).not.toContain(PASSWORD);
  });

  it('REQ-216: an unknown email locks exactly like a real one', async () => {
    const email = 'nobody-at-all@example.com';
    const codes: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      codes.push((await t.login({ email, password: 'guess', code: '123456' })).statusCode);
    }
    expect(codes).toEqual([401, 401, 401, 401, 401, 429]);
    const reasons = t
      .events()
      .filter((e) => e.account_ref === accountRef(email))
      .map((e) => e.reason);
    expect(reasons.slice(0, 5)).toEqual(Array.from({ length: 5 }, () => 'unknown_email'));
    // Case doesn't make a new account.
    const upper = await t.login({ email: email.toUpperCase(), password: 'guess', code: '123456' });
    expect(upper.statusCode).toBe(429);
  });

  it('REQ-216: a success clears the failures, and a lock ends on time', async () => {
    const u = await t.user();
    const s = step();
    for (let i = 0; i < 4; i += 1) {
      expect(
        (await t.login({ email: u.email, password: 'wrong', code: '000000' })).statusCode,
      ).toBe(401);
    }
    const ok = await t.login({ email: u.email, password: PASSWORD, code: totpAt(u.secret, s) });
    expect(ok.statusCode).toBe(200);
    for (let i = 0; i < 4; i += 1) {
      expect(
        (await t.login({ email: u.email, password: 'wrong', code: '000000' })).statusCode,
      ).toBe(401);
    }
    // The fifth consecutive failure locks it; moving the lock into the past lets the next one in.
    expect((await t.login({ email: u.email, password: 'wrong', code: '000000' })).statusCode).toBe(
      401,
    );
    expect(
      (await t.login({ email: u.email, password: PASSWORD, code: totpAt(u.secret, s + 1) }))
        .statusCode,
    ).toBe(429);
    await t.h.db
      .updateTable('login_throttle')
      .set({ locked_until: new Date(Date.now() - 1_000), window_started_at: new Date(0) })
      .where('account_sha256', '=', createHash('sha256').update(u.email).digest())
      .execute();
    const after = await t.login({
      email: u.email,
      password: PASSWORD,
      code: totpAt(u.secret, s + 1),
    });
    expect(after.statusCode).toBe(200);
  });

  it('REQ-216: each failure kind logs its reason, and the counter counts every event', async () => {
    const u = await t.user();
    const s = step();
    await t.login({ email: u.email, password: PASSWORD, code: totpAt(u.secret, s - 3) });
    await t.login({ email: u.email, password: PASSWORD, code: totpAt(u.secret, s) });
    await t.login({ email: u.email, password: PASSWORD, code: totpAt(u.secret, s) });
    await t.h.db
      .updateTable('users')
      .set({ disabled_at: new Date() })
      .where('id', '=', u.id)
      .execute();
    await t.login({ email: u.email, password: PASSWORD, code: totpAt(u.secret, s + 1) });
    // The success at step s forgave the first failure, so three more make five and lock; the
    // next attempt is throttled.
    for (let i = 0; i < 4; i += 1) {
      await t.login({ email: u.email, password: 'wrong', code: '000000' });
    }
    const reasons = t
      .events()
      .filter((e) => e.account_ref === accountRef(u.email))
      .map((e) => [e.security_event, e.reason]);
    expect(reasons).toEqual([
      ['login_failed', 'wrong_code'],
      ['login_failed', 'reused_code'],
      ['login_failed', 'user_disabled'],
      ['login_failed', 'wrong_password'],
      ['login_failed', 'wrong_password'],
      ['login_failed', 'wrong_password'],
      ['login_locked', 'max_failures'],
      ['login_throttled', 'locked'],
    ]);
    const counter = await t.h.metrics.registry.getSingleMetricAsString(
      'relay_security_events_total',
    );
    for (const event of ['login_failed', 'login_locked', 'login_throttled']) {
      expect(counter).toMatch(new RegExp(`relay_security_events_total\\{event="${event}"\\} \\d+`));
    }
  });

  it('REQ-216: more attempts than the window allows get 429 even with no failures', async () => {
    const email = 'busy@example.com';
    expect((await t.login({ email, password: 'x', code: '000000' })).statusCode).toBe(401);
    // Ten attempts so far, failures forgiven: as if nine had succeeded.
    await t.h.db
      .updateTable('login_throttle')
      .set({ attempts: 10, failures: 0 })
      .where('account_sha256', '=', createHash('sha256').update(email).digest())
      .execute();
    const res = await t.login({ email, password: 'x', code: '000000' });
    expect(res.statusCode).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    const last = t
      .events()
      .filter((e) => e.account_ref === accountRef(email))
      .at(-1);
    expect(last).toMatchObject({ security_event: 'login_throttled', reason: 'too_many_attempts' });
  });

  it('REQ-276: every log line of a demo-token request names the credential, never its value', async () => {
    const before = t.lines.length;
    const res = await t.h.app.inject({ method: 'GET', url: '/runs', headers: AUTH });
    expect(res.statusCode).toBe(200);
    const mine = t.lines.slice(before).filter((l) => l.includes('request completed'));
    expect(mine.length).toBeGreaterThan(0);
    for (const l of mine) expect(l).toContain('"auth":"demo_token"');
    const token = AUTH.authorization.replace('Bearer ', '');
    expect(t.lines.join('\n')).not.toContain(token);
  });

  it('REQ-216: bearer, key, session and CSRF failures are security events; the bodies stay v1', async () => {
    const repo = createApiKeyRepository(t.h.db, DEFAULT_SCOPE);
    const minted = mintApiKey('test');
    await repo.create({
      id: 'key_lockout01',
      name: 'events',
      prefix: minted.prefix,
      secretSha256: minted.secretSha256,
      scopes: ['runs:read'],
      createdByUserId: null,
      expiresAt: null,
    });
    const before = t.events().length;
    const get = (headers: Record<string, string>, url = '/runs') =>
      t.h.app.inject({ method: 'GET', url, headers });
    const V1_401 = { error: { code: 'unauthorized', message: 'Missing or invalid bearer token' } };
    const refused401 = async (headers: Record<string, string>): Promise<void> => {
      const res = await get(headers);
      expect(res.statusCode).toBe(401);
      expect(JSON.parse(res.body)).toEqual(V1_401);
      expect(res.headers['www-authenticate']).toBe('Bearer');
    };
    await refused401({ authorization: 'Basic abc' });
    await refused401({ authorization: 'Bearer not-a-token' });
    // Right shape, wrong checksum.
    const broken = `${minted.key.slice(0, -1)}${minted.key.endsWith('A') ? 'B' : 'A'}`;
    await refused401({ authorization: `Bearer ${broken}` });
    // A well-formed key that was never stored.
    await refused401({ authorization: `Bearer ${mintApiKey('test').key}` });
    const scope = await get({ authorization: `Bearer ${minted.key}` }, '/workflows');
    expect(scope.statusCode).toBe(403);
    expect(JSON.parse(scope.body)).toEqual({
      error: { code: 'forbidden', message: 'This API key lacks the workflows:read scope' },
    });
    const keysRoute = await get({ authorization: `Bearer ${minted.key}` }, '/api-keys');
    expect(JSON.parse(keysRoute.body)).toEqual({
      error: { code: 'forbidden', message: 'API keys can not call this route' },
    });
    await refused401({ cookie: '__Host-relay_session=' + 'x'.repeat(43) });
    await refused401({ cookie: '__Host-relay_session=abc' });
    await refused401({});
    const u = await t.user();
    const signed = await t.login({
      email: u.email,
      password: PASSWORD,
      code: totpAt(u.secret, step()),
    });
    const cookie = String(signed.headers['set-cookie']).split(';')[0] ?? '';
    const csrf = await t.h.app.inject({
      method: 'POST',
      url: '/workflows/wf_none/trigger',
      headers: { cookie, 'content-type': 'application/json' },
      payload: '{"input":{}}',
    });
    expect(csrf.statusCode).toBe(403);
    const loginNoCsrf = await t.h.app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: '{}',
    });
    expect(loginNoCsrf.statusCode).toBe(403);

    const got = t
      .events()
      .slice(before)
      .filter((e) => e.account_ref === undefined)
      .map((e) => [e.security_event, e.reason]);
    // A request with no credential at all is not an event.
    expect(got).toEqual([
      ['bearer_rejected', 'malformed_header'],
      ['bearer_rejected', 'unknown_bearer'],
      ['api_key_rejected', 'malformed_key'],
      ['api_key_rejected', 'unknown_revoked_or_expired'],
      ['api_key_forbidden', 'missing_scope'],
      ['api_key_forbidden', 'no_key_route'],
      ['session_rejected', 'no_active_session'],
      ['session_rejected', 'malformed_cookie'],
      ['csrf_rejected', 'platform_route'],
      ['csrf_rejected', 'auth_route'],
    ]);
    const forbidden = t.events().find((e) => e.security_event === 'api_key_forbidden');
    expect(forbidden?.api_key_id).toBe('key_lockout01');
    expect(t.lines.join('\n')).not.toContain(minted.key);
  });
});

describe('security events under graded', () => {
  const t = harness({});
  beforeAll(() => t.start());
  afterAll(() => t.h.close());

  it('REQ-216: graded logs no security event and the counter has no samples', async () => {
    const res = await t.h.app.inject({
      method: 'GET',
      url: '/runs',
      headers: { authorization: 'Bearer wrong' },
    });
    expect(res.statusCode).toBe(401);
    expect((await t.h.app.inject({ method: 'GET', url: '/runs', headers: AUTH })).statusCode).toBe(
      200,
    );
    expect((await t.h.app.inject({ method: 'POST', url: '/auth/login' })).statusCode).toBe(404);
    expect(t.events()).toEqual([]);
    // Not even registered, so a graded scrape carries no HELP or TYPE line for it.
    expect(t.h.metrics.registry.getSingleMetric('relay_security_events_total')).toBeUndefined();
    expect(await t.h.metrics.registry.metrics()).not.toContain('relay_security_events_total');
    // Graded log lines stay v1's: the demo token isn't named on them (REQ-276 is production only).
    expect(t.lines.some((l) => l.includes('"auth":"demo_token"'))).toBe(false);
  });
});
