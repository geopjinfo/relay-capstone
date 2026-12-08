import { randomUUID } from 'node:crypto';
import * as clients from '@relay/clients';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadPrismConfig } from '../../src/config.js';
import { createConnectionHealth } from '../../src/domain/connection-health.js';
import { createProviderConnections } from '../../src/services/provider-connections.js';

const WS = 'ws-1';
const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
// The longest a call may take; a trial is given up only after this plus a cool-down.
const CALL = 10_000;

function setup(trip = true, limits: { maxConnections?: number; maxSamples?: number } = {}) {
  let clock = 1_000_000;
  const health = createConnectionHealth(
    { trip, failures: 3, coolDownMs: 30_000, windowMs: 300_000, ...limits },
    () => clock,
  );
  return {
    health,
    tick: (ms: number) => {
      clock += ms;
    },
  };
}

describe('connection health and circuit breaker (REQ-421 part one)', () => {
  it('REQ-421: failures in a row open the breaker; an answer or a 4xx in between resets the count', () => {
    const { health } = setup();
    health.record(WS, A, 'failed', 10, false);
    health.record(WS, A, 'failed', 10, false);
    health.record(WS, A, 'refused', 10, false);
    health.record(WS, A, 'failed', 10, false);
    health.record(WS, A, 'failed', 10, false);
    expect(health.allow(WS, A, CALL)).toBe('closed');
    health.record(WS, A, 'failed', 10, false);
    expect(health.allow(WS, A, CALL)).toBe('open');
    // Another connection, or the same id in another workspace, is untouched.
    expect(health.allow(WS, B, CALL)).toBe('closed');
    expect(health.allow('ws-2', A, CALL)).toBe('closed');
  });

  it('REQ-421: after the cool-down one call is the trial; an answer closes it, a failure opens it again', () => {
    const { health, tick } = setup();
    for (let i = 0; i < 3; i += 1) health.record(WS, A, 'failed', 5, false);
    tick(29_999);
    expect(health.allow(WS, A, CALL)).toBe('open');
    tick(1);
    expect(health.allow(WS, A, CALL)).toBe('trial');
    // Others keep skipping while the trial is out.
    expect(health.allow(WS, A, CALL)).toBe('open');
    health.record(WS, A, 'failed', 5, true);
    expect(health.allow(WS, A, CALL)).toBe('open');
    expect(health.snapshot(WS).connections[0]).toMatchObject({ state: 'open', retryInMs: 30_000 });
    tick(30_000);
    expect(health.allow(WS, A, CALL)).toBe('trial');
    health.record(WS, A, 'ok', 5, true);
    expect(health.allow(WS, A, CALL)).toBe('closed');
    expect(health.snapshot(WS).connections[0]).toMatchObject({
      state: 'closed',
      consecutiveFailures: 0,
      retryInMs: null,
    });
  });

  it("REQ-421: a slow trial is waited out for its own timeout plus a cool-down before it's given up", () => {
    const { health, tick } = setup();
    for (let i = 0; i < 3; i += 1) health.record(WS, A, 'failed', 5, false);
    tick(30_000);
    // A trial allowed 120 s: a hanging provider gets one call in flight, not one per cool-down.
    expect(health.allow(WS, A, 120_000)).toBe('trial');
    expect(health.snapshot(WS).connections[0]?.state).toBe('half_open');
    tick(149_999);
    expect(health.allow(WS, A, CALL)).toBe('open');
    tick(1);
    expect(health.snapshot(WS).connections[0]).toMatchObject({ state: 'open', retryInMs: 0 });
    expect(health.allow(WS, A, CALL)).toBe('trial');
  });

  it('REQ-421: a neutral call (refused here, or cut short by the caller) says nothing, and a late failure leaves the cool-down alone', () => {
    const { health, tick } = setup();
    for (let i = 0; i < 2; i += 1) health.record(WS, A, 'failed', 5, false);
    health.record(WS, A, 'neutral', 5, false);
    expect(health.snapshot(WS).connections[0]).toMatchObject({
      consecutiveFailures: 2,
      window: { calls: 2 },
    });
    health.record(WS, A, 'failed', 5, false);
    expect(health.allow(WS, A, CALL)).toBe('open');
    // A neutral trial hands the trial back without closing or reopening.
    tick(30_000);
    expect(health.allow(WS, A, CALL)).toBe('trial');
    health.record(WS, A, 'neutral', 5, true);
    expect(health.allow(WS, A, CALL)).toBe('trial');
    health.record(WS, A, 'failed', 5, true);
    tick(10_000);
    // A trial flag the breaker no longer holds is an ordinary call: no reopen under the limit.
    health.record(WS, B, 'failed', 5, true);
    expect(health.allow(WS, B, CALL)).toBe('closed');
    // A call that went out before it opened fails late: still 20 s to go, not 30.
    health.record(WS, A, 'failed', 5, false);
    expect(health.snapshot(WS).connections[0]?.retryInMs).toBe(20_000);
  });

  it('REQ-421: with the breaker off nothing is ever skipped, but the window still counts', () => {
    const { health } = setup(false);
    for (let i = 0; i < 10; i += 1) health.record(WS, A, 'failed', 5, false);
    expect(health.allow(WS, A, CALL)).toBe('closed');
    expect(health.snapshot(WS)).toMatchObject({
      breaker: false,
      connections: [
        { state: 'closed', consecutiveFailures: 10, window: { calls: 10, failures: 10 } },
      ],
    });
  });

  it('REQ-421: the window gives calls, failures, error rate and p50/p95 latency over the last 5 minutes only', () => {
    const { health, tick } = setup(false);
    health.record(WS, A, 'failed', 9_999, false);
    tick(240_000);
    for (let ms = 1; ms <= 20; ms += 1)
      health.record(WS, A, ms === 20 ? 'failed' : 'ok', ms * 10, false);
    tick(60_000);
    // The first sample is now 300 s old and out of the window.
    expect(health.snapshot(WS)).toEqual({
      breaker: false,
      windowMs: 300_000,
      connections: [
        {
          connectionId: A,
          state: 'closed',
          consecutiveFailures: 1,
          retryInMs: null,
          window: { calls: 20, failures: 1, errorRate: 0.05, p50Ms: 100, p95Ms: 190 },
        },
      ],
    });
    tick(300_000);
    expect(health.snapshot(WS).connections[0]?.window).toEqual({
      calls: 0,
      failures: 0,
      errorRate: null,
      p50Ms: null,
      p95Ms: null,
    });
  });

  it('REQ-421: a workspace sees only its own connections, sorted, and memory stays bounded', () => {
    const { health } = setup(true, { maxConnections: 2, maxSamples: 3 });
    health.record(WS, B, 'ok', 1, false);
    health.record(WS, A, 'ok', 1, false);
    health.record('ws-2', A, 'ok', 1, false);
    // Three connections against a cap of two: the least recently used (WS/B) went.
    expect(health.snapshot(WS).connections.map((c) => c.connectionId)).toEqual([A]);
    expect(health.snapshot('ws-2').connections.map((c) => c.connectionId)).toEqual([A]);
    for (let i = 0; i < 5; i += 1) health.record(WS, A, 'ok', 1, false);
    expect(health.snapshot(WS).connections[0]?.window.calls).toBe(3);
  });

  it('REQ-421: the admin health route answers the contract shape for that workspace only, behind the admin token', async () => {
    const { health } = setup();
    for (let i = 0; i < 3; i += 1) health.record(WS, A, 'failed', 40, false);
    health.record('ws-2', B, 'ok', 5, false);
    const adminToken = randomUUID();
    const service = createProviderConnections({
      repo: {
        insert: () => Promise.resolve(true),
        list: () => Promise.resolve([]),
        find: () => Promise.resolve(undefined),
        setEnabled: () => Promise.resolve(undefined),
        rotate: () => Promise.resolve('ok' as const),
        revoke: () => Promise.resolve('ok' as const),
        keys: () => Promise.resolve([]),
        recordKeyError: () => Promise.resolve(),
      },
      cipher: clients.createLocalSecretCipher(Buffer.alloc(32, 9)),
      allowlist: [],
      probe: () => Promise.resolve(true),
      complete: vi.fn(),
      newId: randomUUID,
      log: { warn: () => undefined },
    });
    const app = buildApp({
      logger: pino({ level: 'silent' }),
      chat: { completions: vi.fn() },
      connections: { adminToken, service, health },
    });
    const url = `/admin/workspaces/${WS}/connections/health`;
    try {
      expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
      const reply = await app.inject({
        method: 'GET',
        url,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(reply.statusCode).toBe(200);
      expect(reply.headers['cache-control']).toBe('no-store');
      const body = clients.ProviderConnectionHealthList.parse(reply.json());
      expect(body).toMatchObject({
        breaker: true,
        windowMs: 300_000,
        connections: [{ connectionId: A, state: 'open', consecutiveFailures: 3 }],
      });
      const bad = await app.inject({
        method: 'GET',
        url: '/admin/workspaces/%20bad/connections/health',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(bad.statusCode).toBe(400);
    } finally {
      await app.close();
    }
    // Without the gateway's counters the route still answers, with nothing seen.
    const bare = buildApp({
      logger: pino({ level: 'silent' }),
      chat: { completions: vi.fn() },
      connections: { adminToken, service },
    });
    try {
      const reply = await bare.inject({
        method: 'GET',
        url,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(reply.json()).toEqual({ breaker: false, windowMs: 300_000, connections: [] });
    } finally {
      await bare.close();
    }
  });

  it('REQ-421: the breaker is off by default, and its limits are checked at start', () => {
    const base = { PRISM_DATABASE_URL: 'postgres://prism@localhost/prism' };
    expect(loadPrismConfig(base).breaker).toEqual({ trip: false, failures: 5, coolDownMs: 30_000 });
    expect(
      loadPrismConfig({
        ...base,
        PRISM_CIRCUIT_BREAKER: 'true',
        PRISM_BREAKER_FAILURES: '3',
        PRISM_BREAKER_COOLDOWN_MS: '60000',
      }).breaker,
    ).toEqual({ trip: true, failures: 3, coolDownMs: 60_000 });
    for (const bad of [
      { PRISM_CIRCUIT_BREAKER: 'yes' },
      { PRISM_BREAKER_FAILURES: '0' },
      { PRISM_BREAKER_FAILURES: '101' },
      { PRISM_BREAKER_COOLDOWN_MS: '999' },
    ]) {
      expect(() => loadPrismConfig({ ...base, ...bad })).toThrow(Object.keys(bad)[0]);
    }
  });
});
