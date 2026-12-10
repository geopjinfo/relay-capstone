import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, WORKSPACE_HEADER } from '@relay/contract';
import {
  bucketKey,
  createApiKeyRepository,
  createSessionRepository,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

const MULTI = {
  RELAY_PROFILE: 'production',
  RELAY_TENANCY: 'multi',
  RELAY_DEMO_TOKEN: '',
  RELAY_DEMO_TOKEN_DISABLED: 'true',
  RELAY_LOCAL_LOGIN: 'true',
  RELAY_RATE_ORG: '50',
};

let h: ApiHarness;
let seq = 0;

/** An org with one workspace and the given plan limits; returns the workspace id. */
async function org(limits: Record<string, number> | null): Promise<string> {
  const id = randomUUID().slice(0, 8);
  await h.db
    .insertInto('organizations')
    .values({ id: `org_${id}`, name: id })
    .execute();
  await h.db
    .insertInto('workspaces')
    .values({ id: `ws_${id}`, org_id: `org_${id}`, name: id })
    .execute();
  if (limits !== null) {
    await h.db
      .insertInto('org_plans')
      .values({ org_id: `org_${id}`, plan_key: 'team', limits: JSON.stringify(limits) })
      .execute();
  }
  return `ws_${id}`;
}

async function member(workspaceId: string): Promise<Record<string, string>> {
  const userId = `usr_${randomUUID()}`;
  await h.db
    .insertInto('users')
    .values({ id: userId, email: `${userId}@example.com` })
    .execute();
  await h.db
    .insertInto('workspace_memberships')
    .values({ workspace_id: workspaceId, user_id: userId, role: 'viewer' })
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
  return { cookie, [WORKSPACE_HEADER]: workspaceId };
}

async function key(workspaceId: string): Promise<Record<string, string>> {
  const minted = mintApiKey('test');
  await createApiKeyRepository(h.db, { workspaceId }).create({
    id: `key_or${String(++seq).padStart(6, '0')}`,
    name: 'org limit',
    prefix: minted.prefix,
    secretSha256: minted.secretSha256,
    scopes: ['runs:read'],
    createdByUserId: null,
    expiresAt: null,
  });
  return { authorization: `Bearer ${minted.key}` };
}

const runs = (headers: Record<string, string>) =>
  h.app.inject({ method: 'GET', url: '/runs', headers });

const lines: string[] = [];

function limitedCount(scope: string): Promise<number | undefined> {
  const metric = h.metrics.registry.getSingleMetric('relay_rate_limited_total');
  if (metric === undefined) return Promise.resolve(undefined);
  return metric.get().then((m) => m.values.find((v) => v.labels['scope'] === scope)?.value);
}

describe('org request limit in multi mode (REQ-756)', () => {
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

  it("REQ-756: an org's members and keys share its plan's request limit; another org keeps its own", async () => {
    const ws = await org({ requests_per_window: 4 });
    const other = await org({ requests_per_window: 4 });
    const [alice, bob, k] = [await member(ws), await member(ws), await key(ws)];
    for (const headers of [alice, bob, k, alice])
      expect((await runs(headers)).statusCode).toBe(200);
    const res = await runs(bob);
    expect(res.statusCode).toBe(429);
    expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('rate_limited');
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect((await runs(k)).statusCode).toBe(429);
    expect((await runs(await member(other))).statusCode).toBe(200);
    const rows = await h.db
      .selectFrom('rate_limit_buckets')
      .select(['scope', 'hits'])
      .where('bucket_sha256', '=', bucketKey('org', `org_${ws.slice(3)}`))
      .execute();
    expect(rows).toEqual([{ scope: 'org', hits: 6 }]);
  });

  it('REQ-756: an org with no plan row, and the default org whose unlimited plan sets no request limit, each get RELAY_RATE_ORG', async () => {
    const k = await key(await org(null));
    // The default org has the unlimited plan, which sets no requests_per_window either.
    const fallback = await key(DEFAULT_WORKSPACE_ID);
    for (const headers of [k, fallback]) {
      for (let i = 0; i < 50; i++) expect((await runs(headers)).statusCode).toBe(200);
      expect((await runs(headers)).statusCode).toBe(429);
    }
  });

  it('REQ-756: a refusal for the org records a rate_limited event with reason org and relay_rate_limited_total{scope="org"}', async () => {
    const k = await key(await org({ requests_per_window: 1 }));
    const before = (await limitedCount('org')) ?? 0;
    expect((await runs(k)).statusCode).toBe(200);
    const res = await runs(k);
    expect(res.statusCode).toBe(429);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(await limitedCount('org')).toBe(before + 1);
    expect(
      lines.some(
        (l) => l.includes('"security_event":"rate_limited"') && l.includes('"reason":"org"'),
      ),
    ).toBe(true);
  });

  it("REQ-756: a key's limit defaults to its plan's api_key_requests_per_window", async () => {
    const ws = await org({ api_key_requests_per_window: 2 });
    const [first, second] = [await key(ws), await key(ws)];
    for (let i = 0; i < 2; i++) expect((await runs(first)).statusCode).toBe(200);
    expect((await runs(first)).statusCode).toBe(429);
    expect((await runs(second)).statusCode).toBe(200);
  });
});

describe('org requests with rate limits off in multi mode (REQ-756)', () => {
  beforeAll(async () => {
    setTenancyMode('multi');
    h = await startApi({ env: { ...MULTI, RELAY_RATE_LIMITS: 'false' } });
  });
  afterAll(async () => {
    setTenancyMode('single');
    await h.close();
  });

  it("REQ-756: with RELAY_RATE_LIMITS off an org's members and keys are not limited and nothing is counted", async () => {
    const ws = await org({ requests_per_window: 2, api_key_requests_per_window: 1 });
    const [alice, k] = [await member(ws), await key(ws)];
    for (let i = 0; i < 3; i++) {
      expect((await runs(alice)).statusCode).toBe(200);
      expect((await runs(k)).statusCode).toBe(200);
    }
    const counted = await h.db
      .selectFrom('rate_limit_buckets')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .executeTakeFirstOrThrow();
    expect(Number(counted.n)).toBe(0);
  });
});
