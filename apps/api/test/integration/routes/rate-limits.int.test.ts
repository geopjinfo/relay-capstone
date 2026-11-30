import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody } from '@relay/contract';
import { createApiKeyRepository, DEFAULT_SCOPE } from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const EXPENSE = 'wf_expense_approval';
const SECRET = 'whsec_expense_774';
const BODY = { employee_email: 'dev1@example.com', amount_usd: 250, description: 'Ticket' };
const JSON_TYPE = { 'content-type': 'application/json' };
const LIMITS = {
  RELAY_RATE_WINDOW_SECONDS: '60',
  RELAY_RATE_HOOK_IP: '3',
  RELAY_RATE_HOOK_WORKFLOW: '5',
  RELAY_RATE_API_KEY: '4',
};

const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;
let n = 0;
/** A fresh documentation address per call site, so tests don't share an IP bucket. */
const nextIp = (): string => `192.0.2.${String((n += 1))}`;

function hook(h: ApiHarness, id: string, ip: string, secret = SECRET) {
  return h.app.inject({
    method: 'POST',
    url: `/hooks/${id}`,
    remoteAddress: ip,
    headers: { ...JSON_TYPE, 'x-relay-secret': secret },
    payload: JSON.stringify(BODY),
  });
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

describe('rate limits (production)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({ env: { RELAY_PROFILE: 'production', ...LIMITS } });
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

  it('REQ-260: one workflow gets its limit across many addresses', async () => {
    const id = 'wf_spread_out';
    for (let i = 0; i < 5; i++) expect((await hook(h, id, nextIp())).statusCode).toBe(404);
    const res = await hook(h, id, nextIp());
    expect(res.statusCode).toBe(429);
    expect(errorOf(res.body).code).toBe('rate_limited');
    expect(await limitedCount(h, 'hook_workflow')).toBeGreaterThanOrEqual(1);
  });

  it('REQ-260: an address refused by its own limit does not use up the workflow', async () => {
    const id = 'wf_ip_first';
    const ip = nextIp();
    for (let i = 0; i < 3; i++) await hook(h, id, ip);
    for (let i = 0; i < 5; i++) expect((await hook(h, id, ip)).statusCode).toBe(429);
    // 3 counted on the workflow, so two more addresses still get through to the 404.
    expect((await hook(h, id, nextIp())).statusCode).toBe(404);
    expect((await hook(h, id, nextIp())).statusCode).toBe(404);
    expect((await hook(h, id, nextIp())).statusCode).toBe(429);
  });

  it('REQ-260: each API key gets its limit of platform requests; another key and the demo token are not affected', async () => {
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
    const rows = await h.db
      .selectFrom('rate_limit_buckets')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .executeTakeFirstOrThrow();
    expect(Number(rows.n)).toBe(0);
    expect(h.metrics.registry.getSingleMetric('relay_rate_limited_total')).toBeUndefined();
    const doc = await h.app.inject({ method: 'GET', url: '/docs/json' });
    const parsed: unknown = JSON.parse(doc.body);
    expect(parsed).not.toMatchObject({
      paths: { '/hooks/{workflowId}': { post: { responses: { '429': {} } } } },
    });
  });
});
