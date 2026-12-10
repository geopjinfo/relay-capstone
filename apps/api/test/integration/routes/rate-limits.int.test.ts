import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { base32Decode } from '../../support/base32.js';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody } from '@relay/contract';
import {
  bucketKey,
  createApiKeyRepository,
  createRateLimitRepository,
  createUnitOfWork,
  createAuditRepository,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { rateLimiterContract } from '../../../../../test/harness/platform-contract.js';
import { createRateLimiter } from '../../../src/lib/rate-limiter.js';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { createArgon2Hasher } from '../../../src/lib/password.js';
import { TOTP_STEP_SECONDS, totpAt } from '../../../src/lib/totp.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const EXPENSE = 'wf_expense_approval';
const SECRET = 'whsec_expense_774';
const TRIAGE = 'wf_support_triage';
const TRIAGE_SECRET = 'whsec_triage_501';
const BODY = { employee_email: 'dev1@example.com', amount_usd: 250, description: 'Ticket' };
const JSON_TYPE = { 'content-type': 'application/json' };
const LIMITS = {
  RELAY_RATE_WINDOW_SECONDS: '60',
  RELAY_RATE_HOOK_IP: '3',
  RELAY_RATE_HOOK_WORKFLOW: '6',
  RELAY_RATE_API_KEY: '4',
};

const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;
let n = 0;
/** A fresh documentation address per call site, so tests don't share an IP bucket. */
const nextIp = (): string => `192.0.2.${String((n += 1))}`;

function hook(
  h: ApiHarness,
  id: string,
  ip: string,
  secret = SECRET,
  extra: Record<string, string> = {},
) {
  return h.app.inject({
    method: 'POST',
    url: `/hooks/${id}`,
    remoteAddress: ip,
    headers: { ...JSON_TYPE, 'x-relay-secret': secret, ...extra },
    payload: JSON.stringify(BODY),
  });
}

const PASSWORD = 'correct horse battery staple';

/** Creates a viewer with local login and signs in; returns the session cookie. */
async function viewerCookie(h: ApiHarness): Promise<string> {
  const admin = createUserAdminService({
    uow: createUnitOfWork(h.db, (ex) => ({
      users: createUserRepository(ex),
      audit: createAuditRepository(ex),
    })),
    hasher: createArgon2Hasher(),
  });
  const created = await admin.create({
    email: 'rate-viewer@example.com',
    displayName: null,
    password: PASSWORD,
    orgId: DEFAULT_ORG_ID,
    orgRole: 'member',
    workspaceId: DEFAULT_WORKSPACE_ID,
    workspaceRole: 'viewer',
  });
  if (!created.ok) throw new Error(created.error.message);
  const secret = base32Decode(created.value.totpSecretBase32);
  const login = await h.app.inject({
    method: 'POST',
    url: '/auth/login',
    headers: { 'x-relay-csrf': '1', ...JSON_TYPE },
    payload: JSON.stringify({
      email: 'rate-viewer@example.com',
      password: PASSWORD,
      code: totpAt(secret, Math.floor(Date.now() / 1000 / TOTP_STEP_SECONDS)),
    }),
  });
  expect(login.statusCode).toBe(200);
  return String(login.headers['set-cookie']).split(';')[0] ?? '';
}

async function bucketCount(h: ApiHarness): Promise<number> {
  const rows = await h.db
    .selectFrom('rate_limit_buckets')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .executeTakeFirstOrThrow();
  return Number(rows.n);
}

async function runCount(h: ApiHarness): Promise<number> {
  const row = await h.db
    .selectFrom('runs')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

async function mintKey(h: ApiHarness, id: string): Promise<string> {
  const minted = mintApiKey('test');
  await createApiKeyRepository(h.db, DEFAULT_SCOPE).create({
    id,
    name: id,
    prefix: minted.prefix,
    secretSha256: minted.secretSha256,
    scopes: ['runs:read'],
    createdByUserId: null,
    expiresAt: null,
  });
  return minted.key;
}

function limitedCount(h: ApiHarness, scope: string): Promise<number | undefined> {
  const metric = h.metrics.registry.getSingleMetric('relay_rate_limited_total');
  if (metric === undefined) return Promise.resolve(undefined);
  return metric.get().then((m) => m.values.find((v) => v.labels['scope'] === scope)?.value);
}

function securityCount(h: ApiHarness, event: string): Promise<number> {
  const metric = h.metrics.registry.getSingleMetric('relay_security_events_total');
  if (metric === undefined) return Promise.resolve(0);
  return metric.get().then((m) => m.values.find((v) => v.labels['event'] === event)?.value ?? 0);
}

describe('rate limits (production)', () => {
  let h: ApiHarness;
  const lines: string[] = [];
  beforeAll(async () => {
    h = await startApi({
      env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true', ...LIMITS },
      logger: pino({ level: 'info' }, { write: (line: string) => lines.push(line) }),
    });
    await h.seed();
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-260: one address gets its limit of hooks, then 429 rate_limited with Retry-After and no run', async () => {
    const ip = nextIp();
    for (let i = 0; i < 3; i++) expect((await hook(h, EXPENSE, ip)).statusCode).toBe(202);
    const before = await runCount(h);
    const res = await hook(h, EXPENSE, ip);
    expect(res.statusCode).toBe(429);
    expect(errorOf(res.body)).toEqual({
      code: 'rate_limited',
      message: 'Too many requests. Try again later.',
    });
    const retry = Number(res.headers['retry-after']);
    expect(retry).toBeGreaterThanOrEqual(1);
    expect(retry).toBeLessThanOrEqual(60);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(await runCount(h)).toBe(before);
    // Another address is a separate bucket.
    expect((await hook(h, EXPENSE, nextIp())).statusCode).toBe(202);
    expect(await limitedCount(h, 'hook_ip')).toBeGreaterThanOrEqual(1);
  });

  it('REQ-260: wrong secrets and unknown workflows count too, so probing is limited', async () => {
    const ip = nextIp();
    expect((await hook(h, EXPENSE, ip, 'nope')).statusCode).toBe(403);
    expect((await hook(h, 'wf_nobody_here', ip)).statusCode).toBe(404);
    expect((await hook(h, 'wf_nobody_here', ip)).statusCode).toBe(404);
    expect((await hook(h, EXPENSE, ip)).statusCode).toBe(429);
  });

  it('REQ-260: a forwarded address from an untrusted peer is ignored, so it can not dodge the limit', async () => {
    const ip = nextIp();
    for (let i = 0; i < 3; i++) {
      const xff = { 'x-forwarded-for': `198.51.100.${String(i)}` };
      expect((await hook(h, EXPENSE, ip, 'nope', xff)).statusCode).toBe(403);
    }
    const res = await hook(h, EXPENSE, ip, SECRET, { 'x-forwarded-for': '198.51.100.99' });
    expect(res.statusCode).toBe(429);
  });

  it('REQ-260: one workflow gets its limit of accepted hooks across many addresses; wrong secrets never use it up', async () => {
    for (let i = 0; i < 10; i++) {
      expect((await hook(h, TRIAGE, nextIp(), 'wrong')).statusCode).toBe(403);
    }
    for (let i = 0; i < 6; i++) {
      expect((await hook(h, TRIAGE, nextIp(), TRIAGE_SECRET)).statusCode).toBe(202);
    }
    const before = await runCount(h);
    const res = await hook(h, TRIAGE, nextIp(), TRIAGE_SECRET);
    expect(res.statusCode).toBe(429);
    expect(errorOf(res.body).code).toBe('rate_limited');
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(await runCount(h)).toBe(before);
    // A stranger still hears 403, not 429: the limit says nothing to someone without the secret.
    expect((await hook(h, TRIAGE, nextIp(), 'wrong')).statusCode).toBe(403);
    expect(await limitedCount(h, 'hook_workflow')).toBeGreaterThanOrEqual(1);
  });

  it('REQ-276: a refused webhook secret and every 429 are security events', async () => {
    const rejected = await securityCount(h, 'webhook_rejected');
    const limited = await securityCount(h, 'rate_limited');
    const ip = nextIp();
    const seen = lines.length;
    expect((await hook(h, EXPENSE, ip, 'nope')).statusCode).toBe(403);
    expect(await securityCount(h, 'webhook_rejected')).toBe(rejected + 1);
    // This request's own line: the allowance is per workflow, and EXPENSE has had few.
    expect(
      lines
        .slice(seen)
        .some(
          (l) =>
            l.includes('"security_event":"webhook_rejected"') &&
            l.includes(`"workflow_id":"${EXPENSE}"`),
        ),
    ).toBe(true);
    // Lines are sampled per reason, so look for any of this workflow's; the secret is never in one.
    const rejectedLines = lines.filter((l) => l.includes('"security_event":"webhook_rejected"'));
    expect(rejectedLines.some((l) => l.includes(`"workflow_id":"${EXPENSE}"`))).toBe(true);
    expect(rejectedLines.join('\n')).not.toContain('nope');
    for (let i = 0; i < 2; i++) await hook(h, EXPENSE, ip);
    expect((await hook(h, EXPENSE, ip)).statusCode).toBe(429);
    expect(await securityCount(h, 'rate_limited')).toBe(limited + 1);
  });

  it('REQ-260: session cookies are not limited', async () => {
    const cookie = await viewerCookie(h);
    for (let i = 0; i < 8; i++) {
      const res = await h.app.inject({ method: 'GET', url: '/runs', headers: { cookie } });
      expect(res.statusCode).toBe(200);
    }
  });

  it('REQ-260 REQ-276: each API key gets its limit of platform requests; another key and the demo token are not affected', async () => {
    const key = await mintKey(h, 'key_rate0001');
    const other = await mintKey(h, 'key_rate0002');
    const runs = (token: string) =>
      h.app.inject({ method: 'GET', url: '/runs', headers: { authorization: `Bearer ${token}` } });
    for (let i = 0; i < 4; i++) expect((await runs(key)).statusCode).toBe(200);
    const res = await runs(key);
    expect(res.statusCode).toBe(429);
    expect(errorOf(res.body).code).toBe('rate_limited');
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect((await runs(other)).statusCode).toBe(200);
    // REQ-276: the key's 429 is a security event too.
    expect(
      lines.some(
        (l) => l.includes('"security_event":"rate_limited"') && l.includes('"reason":"api_key"'),
      ),
    ).toBe(true);
    for (let i = 0; i < 6; i++) {
      expect((await h.app.inject({ method: 'GET', url: '/runs', headers: AUTH })).statusCode).toBe(
        200,
      );
    }
    expect(await limitedCount(h, 'api_key')).toBeGreaterThanOrEqual(1);
  });

  it('REQ-260: a key refused by its scope still counts, and its 429 comes before the 403', async () => {
    const key = await mintKey(h, 'key_rate0003');
    const post = () =>
      h.app.inject({
        method: 'POST',
        url: `/workflows/${EXPENSE}/trigger`,
        headers: { authorization: `Bearer ${key}`, ...JSON_TYPE },
        payload: JSON.stringify({ input: BODY }),
      });
    for (let i = 0; i < 4; i++) expect((await post()).statusCode).toBe(403);
    expect((await post()).statusCode).toBe(429);
  });

  it('REQ-260: the production document declares the hook 429', async () => {
    const doc = await h.app.inject({ method: 'GET', url: '/docs/json', headers: AUTH });
    const parsed: unknown = JSON.parse(doc.body);
    expect(parsed).toMatchObject({
      paths: { '/hooks/{workflowId}': { post: { responses: { '429': {} } } } },
    });
  });

  describe('REQ-586: Postgres rate limiter contract', () => {
    rateLimiterContract(() => {
      const id = randomUUID();
      const makeLimiter = (db = h.db) =>
        createRateLimiter({
          repo: createRateLimitRepository(db),
          policy: {
            windowSeconds: 60,
            limits: { hook_ip: 2, hook_workflow: 2, api_key: 2, session: 2, org: 2 },
          },
        });
      return {
        id,
        limiter: makeLimiter(),
        replica: makeLimiter(),
        checkAtAge: (seconds) =>
          h.db.transaction().execute(async (trx) => {
            // Postgres keeps now() fixed in the transaction, including during the check.
            await sql`UPDATE rate_limit_buckets SET window_started_at = now() - make_interval(secs => ${seconds})
            WHERE bucket_sha256 = ${bucketKey('api_key', id)}`.execute(trx);
            return makeLimiter(trx).check('api_key', id);
          }),
      };
    });
  });
});

describe('rate limits (graded)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi();
    await h.seed();
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-260: graded hooks are unlimited and the table stays empty, as in v1', async () => {
    const ip = '192.0.2.250';
    for (let i = 0; i < 12; i++) expect((await hook(h, EXPENSE, ip)).statusCode).toBe(202);
    expect(await bucketCount(h)).toBe(0);
    expect(h.metrics.registry.getSingleMetric('relay_rate_limited_total')).toBeUndefined();
    const doc = await h.app.inject({ method: 'GET', url: '/docs/json' });
    const parsed: unknown = JSON.parse(doc.body);
    expect(parsed).not.toMatchObject({
      paths: { '/hooks/{workflowId}': { post: { responses: { '429': {} } } } },
    });
  });
});

describe('rate limits behind a trusted proxy (production)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({
      env: { RELAY_PROFILE: 'production', RELAY_TRUSTED_PROXIES: '127.0.0.1', ...LIMITS },
    });
  });
  afterAll(async () => {
    await h.close();
  });

  it("REQ-260: behind a listed proxy each client's forwarded address is its own bucket, and an IPv6 /64 is one", async () => {
    const via = (xff: string) =>
      hook(h, 'wf_nobody', '127.0.0.1', SECRET, { 'x-forwarded-for': xff });
    for (let i = 0; i < 3; i++) expect((await via('198.51.100.7')).statusCode).toBe(404);
    expect((await via('198.51.100.7')).statusCode).toBe(429);
    expect((await via('198.51.100.8')).statusCode).toBe(404);
    for (let i = 1; i <= 3; i++) {
      expect((await via(`2001:db8:aa:bb::${String(i)}`)).statusCode).toBe(404);
    }
    expect((await via('2001:db8:aa:bb:ffff::9')).statusCode).toBe(429);
    expect((await via('2001:db8:aa:cc::1')).statusCode).toBe(404);
  });
});

describe('rate limits turned off (production)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({
      env: { RELAY_PROFILE: 'production', RELAY_RATE_LIMITS: 'false', ...LIMITS },
    });
    await h.seed();
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-260: with the flag off nothing is limited or written', async () => {
    const ip = '192.0.2.251';
    for (let i = 0; i < 8; i++) expect((await hook(h, EXPENSE, ip)).statusCode).toBe(202);
    expect(await bucketCount(h)).toBe(0);
    expect(h.metrics.registry.getSingleMetric('relay_rate_limited_total')).toBeUndefined();
  });
});
