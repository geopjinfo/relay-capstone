import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { z } from 'zod';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { migratePrism } from '../../src/migrate.js';
import { spawnGateway, type GatewayChild } from '../support/gateway-child.js';
import { awayFromMinuteEdge, usage } from '../support/prism-db.js';
import { startTlsProvider, type TlsProvider } from '../support/tls-provider.js';

// REQ-427 part three, D-1648: the REQ-123 and REQ-124 races, on a workspace's run key calling a
// route through a provider connection, through the real gateway process and its HTTP route. The
// provider holds its answers until every call was either refused or reached it, so no settle can
// free room mid-race; refused calls must reach no provider.

const ADMIN_TOKEN = `prism-admin-${randomBytes(24).toString('hex')}`;
const PROVIDER_KEY = `sk-race-${randomBytes(20).toString('hex')}`;
const ROUTE = 'race-route';
const MODEL = 'chat-model';
const CALLS = 50;
const MAX_TOKENS = 10;
// $1 a million tokens either way, so a hold in micro-dollars is its token count: the provider
// prompt reserve for one 2-byte message (16 + 2 + 16) plus max_tokens (D-910).
const HOLD = 16 + 2 + 16 + MAX_TOKENS;
// The provider's answer reports 12 + 4 tokens.
const CHARGE = 16;

let tdb: TestDatabase;
let provider: TlsProvider;
let loginUrl = '';
const cleanups: (() => Promise<unknown>)[] = [];

beforeAll(async () => {
  provider = await startTlsProvider('{"category":"refund"}');
  cleanups.push(() => provider.stop());
  provider.accepted.add(PROVIDER_KEY);
  tdb = await createTestDatabase();
  cleanups.push(() => tdb.drop());
  await migratePrism({ databaseUrl: tdb.url });
  const password = randomBytes(12).toString('hex');
  await tdb.pool.query(`ALTER ROLE prism_gateway LOGIN PASSWORD '${password}'`);
  cleanups.push(() => tdb.pool.query('ALTER ROLE prism_gateway NOLOGIN PASSWORD NULL'));
  const login = new URL(tdb.url);
  login.username = 'prism_gateway';
  login.password = password;
  loginUrl = login.toString();
}, 60_000);

afterAll(async () => {
  let first: Error | undefined;
  for (const undo of cleanups.reverse()) {
    try {
      await undo();
    } catch (err) {
      first ??= err instanceof Error ? err : new Error('cleanup failed', { cause: err });
    }
  }
  if (first !== undefined) throw first;
}, 60_000);

/** A gateway whose run keys get these limits, with one routed connection in `workspace`. */
async function routedGateway(
  workspace: string,
  limits: { readonly rpm: number; readonly budgetMicros: number },
): Promise<{ gateway: GatewayChild; runKey: string }> {
  const gateway = await spawnGateway({
    RELAY_PROFILE: 'production',
    NODE_ENV: 'production',
    // info: anything quieter drops the listening line the child waits for.
    LOG_LEVEL: 'info',
    PRISM_DATABASE_URL: loginUrl,
    PRISM_ADMIN_TOKEN: ADMIN_TOKEN,
    PRISM_PROVIDER_CONNECTIONS: 'true',
    PRISM_PROVIDER_KEK: randomBytes(32).toString('base64'),
    PRISM_PROVIDER_ALLOWLIST: JSON.stringify([
      {
        provider: 'racetest',
        baseUrl: provider.baseUrl,
        prices: {
          [MODEL]: {
            inputPerMillion: 1_000_000,
            outputPerMillion: 1_000_000,
            structuredOutput: true,
          },
        },
      },
    ]),
    PRISM_RUN_KEY_RPM: String(limits.rpm),
    PRISM_RUN_KEY_BUDGET_MICROS: String(limits.budgetMicros),
    NODE_EXTRA_CA_CERTS: provider.caFile,
    TEST_CONNECTION_ALLOW: provider.allowEntry,
  });
  cleanups.push(() => gateway.stop());
  const admin = async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const res = await fetch(`${gateway.url}/admin/workspaces/${workspace}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${ADMIN_TOKEN}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} answered ${String(res.status)}: ${text}`);
    return JSON.parse(text);
  };
  const { id } = z.object({ id: z.uuid() }).parse(
    await admin('POST', '/connections', {
      provider: 'racetest',
      baseUrl: provider.baseUrl,
      models: [MODEL],
      apiKey: PROVIDER_KEY,
    }),
  );
  await admin('PUT', `/connections/${id}/enabled`, { enabled: true });
  await admin('POST', `/routes/${ROUTE}`, {
    steps: [{ connectionId: id, model: MODEL, timeoutMs: 10_000, fallback: false }],
  });
  const { key } = z.object({ key: z.string() }).parse(await admin('POST', '/run-key'));
  return { gateway, runKey: key };
}

/**
 * `CALLS` routed calls at once with the run key; the status and Retry-After of each. The provider
 * answers none until every call is accounted for, refused or received, so the race is decided
 * with every admitted hold still open.
 */
async function burst(gateway: GatewayChild, runKey: string) {
  const sentBefore = provider.prompts.length;
  const release = provider.holdAnswers();
  let refused = 0;
  const calls = Array.from({ length: CALLS }, async () => {
    const res = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${runKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: ROUTE,
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: MAX_TOKENS,
      }),
    });
    if (res.status !== 200) refused += 1;
    await res.arrayBuffer();
    return { status: res.status, retryAfter: res.headers.get('retry-after') };
  });
  const deadline = Date.now() + 30_000;
  try {
    while (refused + provider.prompts.length - sentBefore < CALLS && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
  } finally {
    release();
  }
  const answers = await Promise.all(calls);
  return { answers, providerCalls: provider.prompts.length - sentBefore };
}

const statuses = (answers: readonly { readonly status: number }[]) =>
  answers.reduce<Record<string, number>>((n, a) => {
    n[String(a.status)] = (n[String(a.status)] ?? 0) + 1;
    return n;
  }, {});

it('REQ-427: 50 parallel routed calls never spend past the run key budget', async () => {
  // Room for exactly 7 holds, and one micro short of an eighth.
  const budgetMicros = 8 * HOLD - 1;
  const { gateway, runKey } = await routedGateway('ws_race_budget', {
    rpm: 100_000,
    budgetMicros,
  });
  // The login allows 10 connections across gateways, so this one goes before the next starts.
  const { answers, providerCalls } = await burst(gateway, runKey).finally(() => gateway.stop());
  expect(statuses(answers)).toEqual({ '200': 7, '402': 43 });
  expect(providerCalls).toBe(7);
  // Every hold settled to the provider's own count; nothing stays reserved.
  expect(await usage(tdb.pool, 'run:ws_race_budget')).toEqual({
    spent: BigInt(7 * CHARGE),
    reserved: 0n,
  });
}, 90_000);

it('REQ-427: 50 parallel routed calls never pass the run key RPM', async () => {
  const { gateway, runKey } = await routedGateway('ws_race_rpm', {
    rpm: 10,
    budgetMicros: 100_000_000,
  });
  // Right before the burst, so a slow setup can't push it across a minute.
  await awayFromMinuteEdge();
  const { answers, providerCalls } = await burst(gateway, runKey).finally(() => gateway.stop());
  expect(statuses(answers)).toEqual({ '200': 10, '429': 40 });
  expect(providerCalls).toBe(10);
  for (const a of answers.filter((x) => x.status === 429)) {
    expect(Number(a.retryAfter)).toBeGreaterThanOrEqual(1);
    expect(Number(a.retryAfter)).toBeLessThanOrEqual(60);
  }
  // A refused call holds nothing.
  expect(await usage(tdb.pool, 'run:ws_race_rpm')).toEqual({
    spent: BigInt(10 * CHARGE),
    reserved: 0n,
  });
}, 150_000);
