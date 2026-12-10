import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, WORKSPACE_HEADER } from '@relay/contract';
import { bucketKey, createSessionRepository, DEFAULT_WORKSPACE_ID } from '@relay/db';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

const MULTI = {
  RELAY_PROFILE: 'production',
  RELAY_TENANCY: 'multi',
  RELAY_DEMO_TOKEN: '',
  RELAY_DEMO_TOKEN_DISABLED: 'true',
  RELAY_LOCAL_LOGIN: 'true',
  RELAY_RATE_SESSION: '3',
};

/** A workspace member with `sessions` live sessions; returns the cookie of each. */
async function member(h: ApiHarness, sessions = 1): Promise<{ userId: string; cookies: string[] }> {
  const userId = `usr_${randomUUID()}`;
  await h.db
    .insertInto('users')
    .values({ id: userId, email: `${userId}@example.com` })
    .execute();
  await h.db
    .insertInto('workspace_memberships')
    .values({ workspace_id: DEFAULT_WORKSPACE_ID, user_id: userId, role: 'viewer' })
    .execute();
  const cookies: string[] = [];
  for (let i = 0; i < sessions; i++) {
    const minted = mintSessionToken();
    await createSessionRepository(h.db).create({
      id: `ses_${randomUUID()}`,
      tokenSha256: minted.tokenSha256,
      userId,
      method: 'local',
      expiresAt: new Date(Date.now() + 60_000),
      userAgent: null,
    });
    const [cookie] = sessionCookie(minted.token, 60).split(';');
    if (cookie === undefined) throw new Error('missing session cookie');
    cookies.push(cookie);
  }
  return { userId, cookies };
}

const runs = (h: ApiHarness, cookie: string) =>
  h.app.inject({
    method: 'GET',
    url: '/runs',
    headers: { cookie, [WORKSPACE_HEADER]: DEFAULT_WORKSPACE_ID },
  });

function limitedCount(h: ApiHarness, scope: string): Promise<number | undefined> {
  const metric = h.metrics.registry.getSingleMetric('relay_rate_limited_total');
  if (metric === undefined) return Promise.resolve(undefined);
  return metric.get().then((m) => m.values.find((v) => v.labels['scope'] === scope)?.value);
}

describe('signed-in request limit in multi mode (REQ-787)', () => {
  let h: ApiHarness;
  const lines: string[] = [];
  beforeAll(async () => {
    setTenancyMode('multi');
    h = await startApi({
      env: MULTI,
      logger: pino({ level: 'info' }, { write: (line: string) => lines.push(line) }),
    });
  });
  afterAll(async () => {
    setTenancyMode('single');
    await h.close();
  });

  it('REQ-787: multi mode refuses a signed-in session over its request limit with 429 and Retry-After', async () => {
    const { userId, cookies } = await member(h);
    const [cookie = ''] = cookies;
    for (let i = 0; i < 3; i++) expect((await runs(h, cookie)).statusCode).toBe(200);
    const res = await runs(h, cookie);
    expect(res.statusCode).toBe(429);
    expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('rate_limited');
    const retry = Number(res.headers['retry-after']);
    expect(retry).toBeGreaterThanOrEqual(1);
    expect(retry).toBeLessThanOrEqual(60);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(
      lines.some(
        (l) => l.includes('"security_event":"rate_limited"') && l.includes('"reason":"session"'),
      ),
    ).toBe(true);
    expect(await limitedCount(h, 'session')).toBeGreaterThanOrEqual(1);
    // One bucket, keyed by the user and hashed, so neither the id nor a token is stored.
    const rows = await h.db
      .selectFrom('rate_limit_buckets')
      .select(['scope', 'hits'])
      .where('bucket_sha256', '=', bucketKey('session', userId))
      .execute();
    expect(rows).toEqual([{ scope: 'session', hits: 4 }]);
  });

  it("REQ-787: a user's sessions share one limit, and another user is not affected", async () => {
    const alice = await member(h, 2);
    const bob = await member(h);
    const [first = '', second = ''] = alice.cookies;
    for (let i = 0; i < 2; i++) expect((await runs(h, first)).statusCode).toBe(200);
    expect((await runs(h, second)).statusCode).toBe(200);
    expect((await runs(h, second)).statusCode).toBe(429);
    expect((await runs(h, bob.cookies[0] ?? '')).statusCode).toBe(200);
  });

  it('REQ-787: GET /auth/session is not counted, so a user over the limit still opens the console signed in and meets the 429 on its data calls', async () => {
    const { userId, cookies } = await member(h);
    const [cookie = ''] = cookies;
    for (let i = 0; i < 3; i++) expect((await runs(h, cookie)).statusCode).toBe(200);
    expect((await runs(h, cookie)).statusCode).toBe(429);
    for (let i = 0; i < 5; i++) {
      const res = await h.app.inject({ method: 'GET', url: '/auth/session', headers: { cookie } });
      expect(res.statusCode, res.body).toBe(200);
    }
    const rows = await h.db
      .selectFrom('rate_limit_buckets')
      .select(['hits'])
      .where('bucket_sha256', '=', bucketKey('session', userId))
      .execute();
    expect(rows).toEqual([{ hits: 4 }]);
  });

  it('REQ-787: requests refused for CSRF still count against the limit', async () => {
    const { cookies } = await member(h);
    const [cookie = ''] = cookies;
    for (let i = 0; i < 3; i++) {
      const res = await h.app.inject({
        method: 'POST',
        url: '/runs/run_none/cancel',
        headers: { cookie, [WORKSPACE_HEADER]: DEFAULT_WORKSPACE_ID },
      });
      expect(res.statusCode).toBe(403);
    }
    expect((await runs(h, cookie)).statusCode).toBe(429);
  });
});

describe('signed-in requests with rate limits off in multi mode (REQ-787)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    setTenancyMode('multi');
    h = await startApi({ env: { ...MULTI, RELAY_RATE_LIMITS: 'false' } });
  });
  afterAll(async () => {
    setTenancyMode('single');
    await h.close();
  });

  it('REQ-787: with RELAY_RATE_LIMITS off a signed-in user is not limited and nothing is counted', async () => {
    const { cookies } = await member(h);
    for (let i = 0; i < 6; i++) expect((await runs(h, cookies[0] ?? '')).statusCode).toBe(200);
    const counted = await h.db
      .selectFrom('rate_limit_buckets')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .executeTakeFirstOrThrow();
    expect(Number(counted.n)).toBe(0);
  });
});
