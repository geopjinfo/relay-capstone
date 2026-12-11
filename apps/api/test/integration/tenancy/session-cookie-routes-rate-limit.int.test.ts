import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, WORKSPACE_HEADER } from '@relay/contract';
import {
  bucketKey,
  createSessionRepository,
  DEFAULT_ORG_ID,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-787, D-2625: the session-cookie routes outside the platform group share the session bucket.
const PRODUCTION = {
  RELAY_PROFILE: 'production',
  RELAY_DEMO_TOKEN: '',
  RELAY_DEMO_TOKEN_DISABLED: 'true',
  RELAY_LOCAL_LOGIN: 'true',
  RELAY_RATE_SESSION: '3',
};

/** A default-workspace member with one live session; returns its id and request headers. */
async function member(h: ApiHarness): Promise<{ userId: string; headers: Record<string, string> }> {
  const userId = `usr_${randomUUID()}`;
  await h.db
    .insertInto('users')
    .values({ id: userId, email: `${userId}@example.com` })
    .execute();
  await h.db
    .insertInto('org_memberships')
    .values({ user_id: userId, org_id: DEFAULT_ORG_ID, role: 'member' })
    .execute();
  await h.db
    .insertInto('workspace_memberships')
    .values({ workspace_id: DEFAULT_WORKSPACE_ID, user_id: userId, role: 'viewer' })
    .execute();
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
  return { userId, headers: { cookie, 'x-relay-csrf': '1' } };
}

const get = (h: ApiHarness, url: string, headers: Record<string, string> = {}) =>
  h.app.inject({ method: 'GET', url, headers });

async function hitsOf(h: ApiHarness, userId: string): Promise<number> {
  const row = await h.db
    .selectFrom('rate_limit_buckets')
    .select('hits')
    .where('bucket_sha256', '=', bucketKey('session', userId))
    .executeTakeFirst();
  return row?.hits ?? 0;
}

async function sessionBuckets(h: ApiHarness): Promise<number> {
  const counted = await h.db
    .selectFrom('rate_limit_buckets')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('scope', '=', 'session')
    .executeTakeFirstOrThrow();
  return Number(counted.n);
}

describe('session-cookie routes outside the platform group in multi mode (REQ-787)', () => {
  let h: ApiHarness;
  const lines: string[] = [];
  beforeAll(async () => {
    setTenancyMode('multi');
    h = await startApi({
      env: { ...PRODUCTION, RELAY_TENANCY: 'multi' },
      logger: pino({ level: 'info' }, { write: (line: string) => lines.push(line) }),
    });
  });
  afterAll(async () => {
    setTenancyMode('single');
    await h.close();
  });

  it('REQ-787: org and account routes share the session bucket with platform routes and answer 429 past it', async () => {
    const { userId, headers } = await member(h);
    const platform = { ...headers, [WORKSPACE_HEADER]: DEFAULT_WORKSPACE_ID };
    expect((await get(h, '/runs', platform)).statusCode).toBe(200);
    expect((await get(h, '/me/orgs', headers)).statusCode).toBe(200);
    expect((await get(h, '/slugs/check?kind=org&slug=x', headers)).statusCode).toBe(200);
    expect(await hitsOf(h, userId)).toBe(3);
    const limitedLines = () =>
      lines.filter(
        (l) => l.includes('"security_event":"rate_limited"') && l.includes('"reason":"session"'),
      ).length;
    expect(limitedLines()).toBe(0);
    const res = await get(h, '/account', headers);
    expect(res.statusCode).toBe(429);
    expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('rate_limited');
    const retry = Number(res.headers['retry-after']);
    expect(retry).toBeGreaterThanOrEqual(1);
    expect(retry).toBeLessThanOrEqual(60);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(limitedLines()).toBe(1);
    const metric = h.metrics.registry.getSingleMetric('relay_rate_limited_total');
    const values = (await metric?.get())?.values ?? [];
    expect(values.find((v) => v.labels['scope'] === 'session')?.value).toBe(1);
    expect((await get(h, '/me/orgs', headers)).statusCode).toBe(429);
    expect((await get(h, '/runs', platform)).statusCode).toBe(429);
    expect(await hitsOf(h, userId)).toBe(6);
  });

  it('REQ-787: access and provider routes count a signed-in request too, whatever they answer', async () => {
    const { userId, headers } = await member(h);
    expect((await get(h, '/auth/options', headers)).statusCode).toBe(200);
    // No provider is set up here, so the route answers 404; the request still counts.
    expect((await get(h, '/auth/google/start', headers)).statusCode).toBe(404);
    expect(await hitsOf(h, userId)).toBe(2);
  });

  it('REQ-787: a request with no cookie or an unknown cookie is not counted', async () => {
    const before = await sessionBuckets(h);
    const forged = sessionCookie(mintSessionToken().token, 60).split(';')[0] ?? '';
    for (let i = 0; i < 5; i++) {
      expect((await get(h, '/me/orgs')).statusCode).toBe(401);
      expect((await get(h, '/me/orgs', { cookie: forged })).statusCode).toBe(401);
    }
    expect(await sessionBuckets(h)).toBe(before);
  });

  it('REQ-787: GET /auth/session is still not counted once org routes used up the limit', async () => {
    const { userId, headers } = await member(h);
    for (let i = 0; i < 3; i++) expect((await get(h, '/me/orgs', headers)).statusCode).toBe(200);
    expect((await get(h, '/me/orgs', headers)).statusCode).toBe(429);
    for (let i = 0; i < 3; i++) {
      const res = await get(h, '/auth/session', headers);
      expect(res.statusCode, res.body).toBe(200);
    }
    expect(await hitsOf(h, userId)).toBe(4);
  });
});

describe('session-cookie routes outside the platform group in single mode (REQ-787)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({ env: PRODUCTION });
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-787: single mode does not count org or account routes', async () => {
    const { headers } = await member(h);
    for (let i = 0; i < 5; i++) {
      expect((await get(h, '/me/orgs', headers)).statusCode).toBe(200);
      expect((await get(h, '/account', headers)).statusCode).toBe(200);
    }
    expect(await sessionBuckets(h)).toBe(0);
  });
});
