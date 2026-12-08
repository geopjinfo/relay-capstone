import { randomUUID } from 'node:crypto';
import * as clients from '@relay/clients';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { createChatController } from '../../src/controllers/chat-controller.js';
import type {
  ConnectionRepository,
  StoredConnection,
} from '../../src/repositories/connection-repository.js';
import {
  type ConnectionHealth,
  createConnectionHealth,
} from '../../src/domain/connection-health.js';
import { createGatewayService } from '../../src/services/gateway-service.js';
import type { UpstreamCall, UpstreamResult } from '../../src/domain/ports.js';
import { createProviderConnections } from '../../src/services/provider-connections.js';
import { ROUTE_COMPLETE_MAX_CHARS } from '@relay/clients';
import { createRouteTester, TEST_DEADLINE_MS, TEST_PROMPT } from '../../src/services/route-test.js';
import { ANY_ROUTE, EXTERNAL_KEY_POLICY, type VirtualKey } from '../../src/domain/keys.js';
import {
  fakeCache,
  fakeKeys,
  fakeMeter,
  KEY,
  memoryLog,
  scriptedUpstream,
  VKEY,
} from '../support/fakes.js';

const workspace = randomUUID();
const BASE = 'https://models.example.com/v1';
const price = (perMillion: number, structuredOutput = true) => ({
  inputPerMillion: perMillion,
  outputPerMillion: perMillion,
  structuredOutput,
});
const allowlist: clients.ProviderAllowlist = [
  {
    provider: 'example',
    baseUrl: BASE,
    prices: {
      'vendor/smart': price(1_000_000),
      'vendor/pricey': price(9_000_000),
      'vendor/plain': price(1_000_000, false),
    },
  },
];
const FORMAT = {
  type: 'json_schema',
  json_schema: { name: 'triage', schema: { type: 'object' } },
};
const messages = [{ role: 'user', content: 'hello' }];
const ok = (who: string, finish = 'stop'): UpstreamResult => ({
  kind: 'ok',
  body: { choices: [{ message: { role: 'assistant', content: who }, finish_reason: finish }] },
  usage: { prompt: 10, completion: 5 },
});
const down: UpstreamResult = {
  kind: 'failed',
  failure: 'unavailable',
  status: 503,
  message: 'down',
};
const refused: UpstreamResult = {
  kind: 'failed',
  failure: 'rejected',
  status: 400,
  message: 'bad request',
};

type Step = {
  connection: 'a' | 'b' | 'gone';
  model: string;
  timeoutMs?: number;
  fallback?: boolean;
};

async function setup(
  opts: {
    answers?: Partial<Record<'a' | 'b', UpstreamResult>>;
    allowed?: string[];
    keyWorkspace?: string;
    answerReplay?: boolean;
    health?: ConnectionHealth;
    log?: pino.Logger;
    admission?: Parameters<typeof fakeMeter>[0];
    cacheTtlMs?: number;
    external?: boolean;
    /** Shared between setups, to prove one key's or workspace's entries don't serve another. */
    cache?: ReturnType<typeof fakeCache>;
    keyId?: string;
    workspace?: string;
  } = {},
) {
  const ws = opts.workspace ?? workspace;
  const rows: StoredConnection[] = [];
  const repo: ConnectionRepository = {
    insert: (row) => {
      rows.push({ ...row, currentRevoked: false, previous: null });
      return Promise.resolve(true);
    },
    list: () => Promise.resolve(rows),
    find: (_scope, id) => Promise.resolve(rows.find((r) => r.id === id)),
    setEnabled: (_scope, id, enabled) => {
      const row = rows.find((r) => r.id === id);
      if (row === undefined) return Promise.resolve(undefined);
      Object.assign(row, { enabled });
      return Promise.resolve(row);
    },
    rotate: () => Promise.resolve('ok' as const),
    revoke: () => Promise.resolve('ok' as const),
    keys: () => Promise.resolve([]),
    recordKeyError: () => Promise.resolve(),
  };
  const keyA = `sk-a-${randomUUID()}`;
  const keyB = `sk-b-${randomUUID()}`;
  const complete = vi.fn<(b: string, k: string, call: UpstreamCall) => Promise<UpstreamResult>>(
    (_base, apiKey) => {
      const who = apiKey === keyA ? 'a' : 'b';
      return Promise.resolve(opts.answers?.[who] ?? ok(who));
    },
  );
  const connections = createProviderConnections({
    repo,
    cipher: clients.createLocalSecretCipher(Buffer.alloc(32, 9)),
    allowlist,
    probe: () => Promise.resolve(true),
    complete,
    newId: randomUUID,
    log: { warn: () => undefined },
  });
  const ids: Record<'a' | 'b' | 'gone', string> = { a: '', b: '', gone: randomUUID() };
  for (const [name, apiKey] of [
    ['a', keyA],
    ['b', keyB],
  ] as const) {
    const created = await connections.register(ws, {
      provider: 'example',
      baseUrl: BASE,
      models: ['vendor/smart', 'vendor/pricey', 'vendor/plain'],
      apiKey,
    });
    ids[name] = created?.id ?? '';
    await connections.setEnabled(ws, ids[name], true);
  }
  const versions: clients.RouteVersion[] = [];
  const save = (steps: Step[], retired = false, cache = false) => {
    versions.push({
      ...(cache ? { cache: true as const } : {}),
      alias: 'smart',
      version: versions.length + 1,
      steps: steps.map((s) => ({
        connectionId: ids[s.connection],
        model: s.model,
        timeoutMs: s.timeoutMs ?? 5_000,
        fallback: s.fallback ?? true,
      })),
      retired,
      createdAt: '2026-12-07T23:00:00.000000Z',
    });
  };
  const meter = fakeMeter(opts.admission);
  const cache = opts.cache ?? fakeCache();
  const requests = memoryLog();
  const gateway = createGatewayService(
    {
      attemptTimeoutMs: 10_000,
      minAttemptMs: 100,
      defaultMaxTokens: 100,
      holdGraceMs: 30_000,
      answerReplay: opts.answerReplay ?? false,
      ...(opts.cacheTtlMs === undefined ? {} : { cacheTtlMs: opts.cacheTtlMs }),
    },
    {
      connections,
      cache,
      routes: {
        find: (asked, alias, version) =>
          Promise.resolve(
            asked !== ws || alias !== 'smart'
              ? undefined
              : version === undefined
                ? versions.at(-1)
                : versions.find((v) => v.version === version),
          ),
      },
      meter,
      requests,
      upstream: scriptedUpstream([]),
      log: opts.log ?? pino({ level: 'silent' }),
      newId: randomUUID,
      now: () => 0,
      ...(opts.health === undefined ? {} : { health: opts.health }),
      ...(opts.external === true ? { externalKeys: true } : {}),
      keys: fakeKeys({
        [KEY]: {
          ...VKEY,
          ...(opts.keyId === undefined ? {} : { id: opts.keyId }),
          workspaceId: opts.keyWorkspace ?? ws,
          allowedModels: opts.allowed ?? ['smart', `${ids.a}/vendor/smart`],
          ...(opts.external === true ? { policy: EXTERNAL_KEY_POLICY } : {}),
        },
      }),
    },
  );
  const controller = createChatController(gateway);
  const chat = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    controller.completions({
      body,
      header: (name) => (name === 'authorization' ? `Bearer ${KEY}` : headers[name]),
    });
  const calledWith = () =>
    complete.mock.calls.map(([, apiKey, call]) => ({
      who: apiKey === keyA ? 'a' : 'b',
      model: call.target.model,
      timeoutMs: call.timeoutMs,
    }));
  return {
    cache,
    chat,
    complete,
    calledWith,
    connections,
    gateway,
    ids,
    meter,
    requests,
    rows,
    save,
  };
}

describe('serving workspace routes (REQ-415 part two)', () => {
  it('REQ-415: a route name in model runs the steps in order and a failure moves on when fallback is on', async () => {
    const s = await setup({ answers: { a: down } });
    s.save([
      { connection: 'a', model: 'vendor/smart' },
      { connection: 'b', model: 'vendor/smart' },
    ]);
    const reply = await s.chat({ model: 'smart', messages });
    expect(reply.status).toBe(200);
    expect(reply.headers['x-prism-route-version']).toBe('1');
    expect(reply.headers['x-prism-fallback']).toBe('true');
    expect(s.calledWith().map((c) => c.who)).toEqual(['a', 'b']);
    expect(s.requests.rows[0]).toMatchObject({
      alias: 'smart',
      provider: s.ids.b,
      model: 'vendor/smart',
      attempts: 2,
      fallback: true,
    });
  });

  it('REQ-415: with fallback off a step failure ends the call, and a request error never falls back', async () => {
    const off = await setup({ answers: { a: down } });
    off.save([
      { connection: 'a', model: 'vendor/smart', fallback: false },
      { connection: 'b', model: 'vendor/smart' },
    ]);
    expect((await off.chat({ model: 'smart', messages })).status).toBe(502);
    expect(off.calledWith().map((c) => c.who)).toEqual(['a']);

    const bad = await setup({ answers: { a: refused } });
    bad.save([
      { connection: 'a', model: 'vendor/smart' },
      { connection: 'b', model: 'vendor/smart' },
    ]);
    expect((await bad.chat({ model: 'smart', messages })).status).toBe(422);
    expect(bad.calledWith().map((c) => c.who)).toEqual(['a']);
  });

  it("REQ-415: each attempt gets its step's timeout, cut to the caller's deadline", async () => {
    const s = await setup({ answers: { a: down } });
    s.save([
      { connection: 'a', model: 'vendor/smart', timeoutMs: 2_000 },
      { connection: 'b', model: 'vendor/smart', timeoutMs: 30_000 },
    ]);
    await s.chat({ model: 'smart', messages });
    expect(s.calledWith().map((c) => c.timeoutMs)).toEqual([2_000, 30_000]);

    const short = await setup({ answers: { a: down } });
    short.save([
      { connection: 'a', model: 'vendor/smart', timeoutMs: 2_000 },
      { connection: 'b', model: 'vendor/smart', timeoutMs: 30_000 },
    ]);
    await short.chat({ model: 'smart', messages }, { 'x-prism-timeout-ms': '1500' });
    expect(short.calledWith().map((c) => c.timeoutMs)).toEqual([1_500, 1_500]);
  });

  it('REQ-570: a replayed answer names the route version that answered it, not the newest one', async () => {
    const s = await setup({ answerReplay: true });
    s.save([{ connection: 'a', model: 'vendor/smart' }]);
    const step = { 'idempotency-key': 'run_r1:2', 'x-relay-call-phase': 'first' };
    const first = await s.chat({ model: 'smart', messages }, step);
    expect(first.headers['x-prism-route-version']).toBe('1');
    // A new version goes live between the crash and the retry.
    s.save([{ connection: 'b', model: 'vendor/smart' }]);
    const again = await s.chat({ model: 'smart', messages }, step);
    expect(again.headers['x-prism-replay']).toBe('true');
    expect(again.headers['x-prism-route-version']).toBe('1');
    expect(again.headers['x-prism-provider']).toBe(s.ids.a);
    expect(s.calledWith().map((c) => c.who)).toEqual(['a']);
    expect(s.requests.rows.map((r) => r.replayed)).toEqual([false, true]);
  });

  it('REQ-415: x-prism-route-version pins a version, and a bad, missing or retired one is refused before any hold', async () => {
    const s = await setup();
    s.save([{ connection: 'a', model: 'vendor/smart' }]);
    s.save([{ connection: 'b', model: 'vendor/smart' }]);
    const pinned = await s.chat({ model: 'smart', messages }, { 'x-prism-route-version': '1' });
    expect(pinned.status).toBe(200);
    expect(pinned.headers['x-prism-route-version']).toBe('1');
    expect(s.calledWith().map((c) => c.who)).toEqual(['a']);
    const latest = await s.chat({ model: 'smart', messages });
    expect(latest.headers['x-prism-route-version']).toBe('2');
    const admitted = s.meter.admits.length;

    for (const pin of ['abc', '0', '1001', '1.5']) {
      const reply = await s.chat({ model: 'smart', messages }, { 'x-prism-route-version': pin });
      expect(reply.status, pin).toBe(400);
    }
    const onSelector = await s.chat(
      { model: `${s.ids.a}/vendor/smart`, messages },
      { 'x-prism-route-version': '1' },
    );
    expect(onSelector.status).toBe(400);
    expect(
      (await s.chat({ model: 'smart', messages }, { 'x-prism-route-version': '9' })).status,
    ).toBe(403);
    s.save([], true);
    expect((await s.chat({ model: 'smart', messages })).status).toBe(403);
    // Retiring stops a caller pinned to an older, live version too.
    expect(
      (await s.chat({ model: 'smart', messages }, { 'x-prism-route-version': '1' })).status,
    ).toBe(403);
    expect(
      (await s.chat({ model: 'smart', messages }, { 'x-prism-route-version': '01' })).status,
    ).toBe(400);
    expect(s.meter.admits).toHaveLength(admitted);
  });

  it('REQ-415: a key must list the route name, and an unknown route is not allowed', async () => {
    const s = await setup({ allowed: [] });
    s.save([{ connection: 'a', model: 'vendor/smart' }]);
    expect((await s.chat({ model: 'smart', messages })).status).toBe(403);
    const listed = await setup();
    expect((await listed.chat({ model: 'smart', messages })).status).toBe(403);
    expect(s.complete).not.toHaveBeenCalled();
    expect(listed.complete).not.toHaveBeenCalled();
    expect(s.meter.admits).toHaveLength(0);
    expect(listed.meter.admits).toHaveLength(0);
  });

  it('REQ-415: steps on a missing connection, a revoked key or a model the connection dropped are skipped', async () => {
    const s = await setup();
    s.save([
      { connection: 'gone', model: 'vendor/smart' },
      { connection: 'a', model: 'vendor/smart' },
      { connection: 'b', model: 'vendor/pricey' },
      { connection: 'b', model: 'vendor/smart' },
    ]);
    const a = s.rows.find((r) => r.id === s.ids.a);
    const b = s.rows.find((r) => r.id === s.ids.b);
    if (a === undefined || b === undefined) throw new Error('connections not registered');
    Object.assign(a, { currentRevoked: true });
    Object.assign(b, { models: ['vendor/smart'] });
    const reply = await s.chat({ model: 'smart', messages });
    expect(reply.status).toBe(200);
    expect(reply.headers['x-prism-fallback']).toBe('false');
    expect(s.calledWith()).toEqual([{ who: 'b', model: 'vendor/smart', timeoutMs: 5_000 }]);
  });

  it('REQ-415: steps on a disabled connection, or without structured output for a json_schema call, are skipped; none left is a 502 with no hold', async () => {
    const s = await setup();
    s.save([
      { connection: 'a', model: 'vendor/smart' },
      { connection: 'b', model: 'vendor/plain' },
      { connection: 'b', model: 'vendor/smart' },
    ]);
    await s.connections.setEnabled(workspace, s.ids.a, false);
    const reply = await s.chat({ model: 'smart', messages, response_format: FORMAT });
    expect(reply.status).toBe(200);
    expect(s.calledWith()).toEqual([{ who: 'b', model: 'vendor/smart', timeoutMs: 5_000 }]);

    await s.connections.setEnabled(workspace, s.ids.b, false);
    const admitted = s.meter.admits.length;
    const none = await s.chat({ model: 'smart', messages });
    expect(none.status).toBe(502);
    expect(s.meter.admits).toHaveLength(admitted);
  });

  it('REQ-415: the hold covers the dearest usable step and the charge is the answering step', async () => {
    const cheap = await setup();
    cheap.save([{ connection: 'a', model: 'vendor/smart' }]);
    await cheap.chat({ model: 'smart', messages });
    const both = await setup();
    both.save([
      { connection: 'a', model: 'vendor/smart' },
      { connection: 'b', model: 'vendor/pricey' },
    ]);
    await both.chat({ model: 'smart', messages });
    const cheapHold = cheap.meter.admits[0]?.holdMicros ?? 0n;
    const bothHold = both.meter.admits[0]?.holdMicros ?? 0n;
    expect(bothHold).toBe(cheapHold * 9n);

    // A dearer step that is skipped, or that sits after a step with fallback off, holds nothing.
    const trimmed = await setup();
    trimmed.save([
      { connection: 'b', model: 'vendor/pricey' },
      { connection: 'a', model: 'vendor/smart', fallback: false },
      { connection: 'a', model: 'vendor/pricey' },
    ]);
    await trimmed.connections.setEnabled(workspace, trimmed.ids.b, false);
    await trimmed.chat({ model: 'smart', messages });
    expect(trimmed.meter.admits[0]?.holdMicros).toBe(cheapHold);
    // 15 tokens at a dollar per million, answered by the first, cheaper step.
    expect(both.meter.settles[0]?.actualMicros).toBe(15n);
  });

  it('REQ-416: a run key calls any route of its own workspace by name, and nothing else', async () => {
    const s = await setup({ allowed: ['@routes'] });
    s.save([{ connection: 'a', model: 'vendor/smart' }]);
    expect((await s.chat({ model: 'smart', messages })).status).toBe(200);
    expect((await s.chat({ model: `${s.ids.a}/vendor/smart`, messages })).status).toBe(403);
    expect((await s.chat({ model: 'other', messages })).status).toBe(403);
    expect((await s.chat({ model: '@routes', messages })).status).toBe(403);
    expect(s.calledWith()).toHaveLength(1);
  });

  it("REQ-416: a run key reaches no built-in alias, no other workspace's route, and never streams", async () => {
    const s = await setup({ allowed: ['@routes'] });
    s.save([{ connection: 'a', model: 'vendor/smart' }]);
    expect((await s.chat({ model: 'fast', messages })).status).toBe(403);
    expect((await s.chat({ model: 'smart', messages, stream: true })).status).toBe(400);
    expect(s.calledWith()).toHaveLength(0);
    expect(s.meter.admits).toHaveLength(0);

    const other = await setup({ allowed: ['@routes'], keyWorkspace: randomUUID() });
    other.save([{ connection: 'a', model: 'vendor/smart' }]);
    expect((await other.chat({ model: 'smart', messages })).status).not.toBe(200);
    expect(other.calledWith()).toHaveLength(0);
  });
});

describe('connection health and circuit breaker in the route chain (REQ-421 part one)', () => {
  const breaker = (trip = true) => {
    let clock = 0;
    const health = createConnectionHealth(
      { trip, failures: 2, coolDownMs: 30_000, windowMs: 300_000 },
      () => clock,
    );
    return {
      health,
      tick: (ms: number) => {
        clock += ms;
      },
    };
  };

  it('REQ-421: failures in a row open a connection, and its step is then skipped without a call while the chain moves on', async () => {
    const b = breaker();
    const lines: string[] = [];
    const log = pino({ level: 'info' }, { write: (line: string) => lines.push(line) });
    const s = await setup({ answers: { a: down }, health: b.health, log });
    s.save([
      { connection: 'a', model: 'vendor/smart' },
      { connection: 'b', model: 'vendor/smart' },
    ]);
    await s.chat({ model: 'smart', messages });
    await s.chat({ model: 'smart', messages });
    expect(s.calledWith().map((c) => c.who)).toEqual(['a', 'b', 'a', 'b']);
    const reply = await s.chat({ model: 'smart', messages });
    expect(reply.status).toBe(200);
    expect(reply.headers['x-prism-fallback']).toBe('true');
    // The third call never reached a.
    expect(s.calledWith().map((c) => c.who)).toEqual(['a', 'b', 'a', 'b', 'b']);
    expect(s.requests.rows.at(-1)).toMatchObject({ provider: s.ids.b, attempts: 1 });
    const skipped = lines
      .map((l): unknown => JSON.parse(l))
      .filter((l) => typeof l === 'object' && l !== null && 'reason' in l);
    expect(skipped).toEqual([
      expect.objectContaining({
        msg: 'route step skipped',
        reason: 'circuit_open',
        provider: s.ids.a,
        route: 'smart',
        route_step: 0,
      }),
    ]);
    expect(b.health.snapshot(workspace).connections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ connectionId: s.ids.a, state: 'open', consecutiveFailures: 2 }),
        expect.objectContaining({ connectionId: s.ids.b, state: 'closed' }),
      ]),
    );
  });

  it('REQ-421: with every step cooling down the call is a 502 naming the cool-down, and after it one trial call goes through', async () => {
    const b = breaker();
    const s = await setup({ answers: { a: down }, health: b.health });
    s.save([{ connection: 'a', model: 'vendor/smart' }]);
    await s.chat({ model: 'smart', messages });
    await s.chat({ model: 'smart', messages });
    const skipped = await s.chat({ model: 'smart', messages });
    expect(skipped.status).toBe(502);
    expect(JSON.stringify(skipped.body)).toContain('cools down after repeated failures');
    expect(s.calledWith()).toHaveLength(2);
    b.tick(30_000);
    await s.chat({ model: 'smart', messages });
    expect(s.calledWith()).toHaveLength(3);
    // The trial failed, so the next call is skipped again.
    await s.chat({ model: 'smart', messages });
    expect(s.calledWith()).toHaveLength(3);
  });

  it('REQ-421: a direct connection/model call is skipped the same way; a 4xx refusal never trips it', async () => {
    const b = breaker();
    const s = await setup({ answers: { a: down }, health: b.health });
    const direct = `${s.ids.a}/vendor/smart`;
    await s.chat({ model: direct, messages });
    await s.chat({ model: direct, messages });
    expect((await s.chat({ model: direct, messages })).status).toBe(502);
    expect(s.calledWith()).toHaveLength(2);

    const r = breaker();
    const bad = await setup({ answers: { a: refused }, health: r.health });
    bad.save([{ connection: 'a', model: 'vendor/smart' }]);
    for (let i = 0; i < 3; i += 1) await bad.chat({ model: 'smart', messages });
    expect(bad.calledWith()).toHaveLength(3);
    expect(r.health.snapshot(workspace).connections[0]).toMatchObject({
      state: 'closed',
      window: { calls: 3, failures: 0 },
    });
  });

  it('REQ-421: with the breaker off every step is still called, and the window still counts', async () => {
    const b = breaker(false);
    const s = await setup({ answers: { a: down }, health: b.health });
    s.save([{ connection: 'a', model: 'vendor/smart' }]);
    for (let i = 0; i < 3; i += 1) await s.chat({ model: 'smart', messages });
    expect(s.calledWith()).toHaveLength(3);
    expect(b.health.snapshot(workspace)).toMatchObject({
      breaker: false,
      connections: [{ state: 'closed', window: { calls: 3, failures: 3, errorRate: 1 } }],
    });
  });

  it("REQ-421: a timeout cut short by the caller's deadline, or a refusal made before any call, never counts against the connection", async () => {
    const timedOut: UpstreamResult = {
      kind: 'failed',
      failure: 'timeout',
      status: 0,
      message: 'upstream timed out',
    };
    const b = breaker();
    const s = await setup({ answers: { a: timedOut }, health: b.health });
    s.save([{ connection: 'a', model: 'vendor/smart', timeoutMs: 5_000 }]);
    for (let i = 0; i < 3; i += 1)
      await s.chat({ model: 'smart', messages }, { 'x-prism-timeout-ms': '1500' });
    expect(s.calledWith()).toHaveLength(3);
    expect(b.health.snapshot(workspace).connections[0]).toMatchObject({
      state: 'closed',
      consecutiveFailures: 0,
      window: { calls: 0 },
    });
    // At its own full timeout the same failure counts.
    await s.chat({ model: 'smart', messages });
    await s.chat({ model: 'smart', messages });
    expect(b.health.snapshot(workspace).connections[0]).toMatchObject({ state: 'open' });

    const local: UpstreamResult = { ...refused, local: true };
    const l = breaker();
    const mapped = await setup({ answers: { a: local }, health: l.health });
    mapped.save([{ connection: 'a', model: 'vendor/smart' }]);
    await mapped.chat({ model: 'smart', messages });
    expect(l.health.snapshot(workspace).connections[0]?.window.calls).toBe(0);
  });

  it('REQ-421: a real failure earlier in the chain is the answer, not a later skip; a skipped step with fallback off ends the chain', async () => {
    const b = breaker();
    const s = await setup({ answers: { a: down, b: refused }, health: b.health });
    // Open b's breaker by hand: b fails twice through a route of its own.
    s.save([{ connection: 'b', model: 'vendor/smart' }]);
    b.health.record(workspace, s.ids.b, 'failed', 1, false);
    b.health.record(workspace, s.ids.b, 'failed', 1, false);
    s.save([
      { connection: 'a', model: 'vendor/smart' },
      { connection: 'b', model: 'vendor/smart', fallback: false },
      { connection: 'a', model: 'vendor/pricey' },
    ]);
    const reply = await s.chat({ model: 'smart', messages });
    expect(reply.status).toBe(502);
    expect(JSON.stringify(reply.body)).not.toContain('cools down');
    // a was called, b skipped, and nothing after b's fallback-off step ran.
    expect(s.calledWith()).toEqual([{ who: 'a', model: 'vendor/smart', timeoutMs: 5_000 }]);
    expect(s.requests.rows.at(-1)).toMatchObject({ provider: s.ids.a, attempts: 1 });
  });
});

describe('testing a route from Admin (REQ-426 part one)', () => {
  const runKey = (over: Partial<VirtualKey> = {}): VirtualKey => ({
    ...VKEY,
    id: `run:${workspace}`,
    workspaceId: workspace,
    allowedModels: [ANY_ROUTE],
    ...over,
  });
  const tester = (
    gateway: Parameters<typeof createRouteTester>[0]['gateway'],
    key?: VirtualKey,
    retired = false,
  ) =>
    createRouteTester({
      keys: { findById: (id) => Promise.resolve(id === key?.id ? key : undefined) },
      routes: {
        find: (ws, alias) =>
          Promise.resolve(ws === workspace && alias === 'smart' ? { retired } : undefined),
      },
      gateway,
      now: () => 0,
    });

  it("REQ-426: sends one fixed prompt through the route as the workspace's run key, metered and logged like a run's call", async () => {
    const s = await setup({ answers: { a: down } });
    s.save([
      { connection: 'a', model: 'vendor/smart' },
      { connection: 'b', model: 'vendor/smart' },
    ]);
    const out = await tester(s.gateway, runKey()).test(workspace, 'smart');
    expect(out).toEqual({
      alias: 'smart',
      ok: true,
      status: 200,
      latencyMs: 0,
      connectionId: s.ids.b,
      model: null,
      fallback: true,
      answer: 'b',
    });
    expect(s.complete.mock.calls.map(([, , call]) => call.body['messages'])).toEqual([
      [{ role: 'user', content: TEST_PROMPT }],
      [{ role: 'user', content: TEST_PROMPT }],
    ]);
    expect(s.meter.admits).toHaveLength(1);
    expect(s.requests.rows).toEqual([
      expect.objectContaining({ keyId: `run:${workspace}`, workspaceId: workspace, status: 200 }),
    ]);
  });

  it('REQ-426: a route that fails answers its code, and no run key means nothing is sent', async () => {
    const s = await setup({ answers: { a: down, b: down } });
    s.save([
      { connection: 'a', model: 'vendor/smart' },
      { connection: 'b', model: 'vendor/smart' },
    ]);
    const failed = await tester(s.gateway, runKey()).test(workspace, 'smart');
    expect(failed).toMatchObject({
      ok: false,
      status: 502,
      error: { code: 'upstream_unavailable' },
    });
    const calls = s.complete.mock.calls.length;
    expect(await tester(s.gateway, runKey()).test(workspace, 'nope')).toEqual({
      kind: 'not_found',
    });
    expect(await tester(s.gateway, runKey(), true).test(workspace, 'smart')).toEqual({
      kind: 'not_found',
    });
    for (const key of [
      undefined,
      runKey({ enabled: false }),
      runKey({ workspaceId: 'ws_other' }),
      // An operator's key that took the run key's id is not the key runs use.
      runKey({ allowedModels: ['smart'] }),
      runKey({ policy: { ...VKEY.policy, origin: 'showcase' } }),
    ]) {
      expect(await tester(s.gateway, key).test(workspace, 'smart')).toEqual({
        kind: 'run_key_missing',
      });
    }
    expect(s.complete.mock.calls.length).toBe(calls);
  });

  it("REQ-426: a test is cut to 30 seconds whatever the step's timeout, and the run key's limits refuse it like a run's call", async () => {
    const s = await setup();
    s.save([{ connection: 'a', model: 'vendor/smart', timeoutMs: 120_000 }]);
    expect(await tester(s.gateway, runKey()).test(workspace, 'smart')).toMatchObject({ ok: true });
    const [first] = s.calledWith();
    expect(first?.timeoutMs).toBeGreaterThan(0);
    expect(first?.timeoutMs).toBeLessThanOrEqual(TEST_DEADLINE_MS);

    for (const [admission, status] of [
      ['rate_limited', 429],
      ['budget_exhausted', 402],
    ] as const) {
      const limited = await setup({ admission });
      limited.save([{ connection: 'a', model: 'vendor/smart' }]);
      expect(await tester(limited.gateway, runKey()).test(workspace, 'smart')).toMatchObject({
        ok: false,
        status,
      });
      expect(limited.complete).not.toHaveBeenCalled();
    }
  });

  it("REQ-338: a simulator call sends the caller's messages as the run key and returns the whole answer and usage", async () => {
    const s = await setup({
      answers: {
        a: {
          kind: 'ok',
          body: {
            model: 'vendor/smart',
            choices: [
              { message: { role: 'assistant', content: '{"x":1}' }, finish_reason: 'stop' },
            ],
            usage: { prompt_tokens: 12, completion_tokens: 3 },
          },
          usage: { prompt: 12, completion: 3 },
        },
      },
    });
    s.save([{ connection: 'a', model: 'vendor/smart' }]);
    const sent = [
      { role: 'system' as const, content: 'Classify.' },
      { role: 'user' as const, content: 'A refund, please' },
    ];
    const out = await tester(s.gateway, runKey()).complete(workspace, 'smart', {
      messages: sent,
      maxTokens: 256,
      temperature: 0,
    });
    expect(out).toEqual({
      alias: 'smart',
      ok: true,
      status: 200,
      latencyMs: 0,
      connectionId: s.ids.a,
      model: 'vendor/smart',
      fallback: false,
      text: '{"x":1}',
      finishReason: 'stop',
      usage: { prompt: 12, completion: 3 },
    });
    expect(s.complete.mock.calls.map(([, , call]) => call.body['messages'])).toEqual([sent]);
    expect(s.requests.rows).toEqual([
      expect.objectContaining({ keyId: `run:${workspace}`, workspaceId: workspace, status: 200 }),
    ]);
  });

  it('REQ-338: a provider answer with no usage is estimated, never read as 0 tokens', async () => {
    const s = await setup({
      answers: {
        a: {
          kind: 'ok',
          body: { choices: [{ message: { role: 'assistant', content: '{"label":"spam"}' } }] },
          usage: undefined,
        },
      },
    });
    s.save([{ connection: 'a', model: 'vendor/smart' }]);
    const out = await tester(s.gateway, runKey()).complete(workspace, 'smart', {
      messages: [{ role: 'user', content: 'Label this message for me, please.' }],
      maxTokens: 64,
      temperature: 0,
    });
    if (!('ok' in out) || !out.ok) throw new Error('the call failed');
    // A token per three characters, rounded up: 34 characters in, 16 out.
    expect(out.usage).toEqual({ prompt: 12, completion: 6 });
  });

  it('REQ-338: a simulator call needs the run key and a live route, and an answer past the cap is refused, not cut', async () => {
    // Counted in UTF-16 units, as the api's schema reads it: half as many emoji are already too long.
    const long = '\u{1F600}'.repeat(ROUTE_COMPLETE_MAX_CHARS / 2 + 1);
    const s = await setup({ answers: { a: ok(long) } });
    s.save([{ connection: 'a', model: 'vendor/smart' }]);
    const req = {
      messages: [{ role: 'user' as const, content: 'hi' }],
      maxTokens: 8,
      temperature: 0,
    };
    expect(await tester(s.gateway, undefined).complete(workspace, 'smart', req)).toEqual({
      kind: 'run_key_missing',
    });
    expect(await tester(s.gateway, runKey(), true).complete(workspace, 'smart', req)).toEqual({
      kind: 'not_found',
    });
    expect(s.complete).not.toHaveBeenCalled();
    expect(await tester(s.gateway, runKey()).complete(workspace, 'smart', req)).toMatchObject({
      ok: false,
      status: 502,
      error: { code: 'answer_too_large' },
    });
  });
});

describe('the exact-match cache on a workspace route (REQ-422)', () => {
  const TTL = 60_000;
  const call = { model: 'smart', messages, temperature: 0 };
  const allow = { 'x-prism-cache': 'allow' };

  it('REQ-422: a route version saved with the cache on answers an identical call from the cache, at no cost', async () => {
    const s = await setup({ cacheTtlMs: TTL });
    s.save([{ connection: 'a', model: 'vendor/smart' }], false, true);
    const first = await s.chat(call, allow);
    expect(first.status).toBe(200);
    expect(first.headers['x-prism-cache']).toBe('miss');
    const again = await s.chat(call, allow);
    expect(again.status).toBe(200);
    expect(again.headers['x-prism-cache']).toBe('hit');
    expect(again.headers['x-prism-cost-usd']).toBe('0.000000');
    // A repair call pins the version its first call got, so a hit names it too.
    expect(again.headers['x-prism-route-version']).toBe('1');
    expect(again.body).toEqual(first.body);
    expect(s.calledWith()).toHaveLength(1);
    expect(s.meter.admits).toHaveLength(1);
    expect(s.requests.rows.map((r) => r.cacheHit)).toEqual([false, true]);
    expect(s.cache.puts.map((p) => p.ttlMs)).toEqual([TTL]);
  });

  it('REQ-422: a route saved without the cache never reads or writes it, even when the caller allows it', async () => {
    const s = await setup({ cacheTtlMs: TTL });
    s.save([{ connection: 'a', model: 'vendor/smart' }]);
    await s.chat(call, allow);
    const again = await s.chat(call, allow);
    expect(again.headers['x-prism-cache']).toBe('miss');
    expect(s.calledWith()).toHaveLength(2);
    expect(s.cache.gets).toHaveLength(0);
    expect(s.cache.puts).toHaveLength(0);
  });

  it('REQ-422: a repair call, temperature above 0, no opt-in or no TTL is never served from the cache', async () => {
    const cases: [string, Record<string, unknown>, Record<string, string>, number][] = [
      [
        'repair',
        call,
        { ...allow, 'idempotency-key': 'run_r1:2', 'x-relay-call-phase': 'repair' },
        TTL,
      ],
      ['temperature', { ...call, temperature: 0.2 }, allow, TTL],
      ['no opt-in', call, {}, TTL],
      ['no ttl', call, allow, 0],
    ];
    for (const [name, body, headers, ttl] of cases) {
      const s = await setup({ cacheTtlMs: ttl });
      s.save([{ connection: 'a', model: 'vendor/smart' }], false, true);
      await s.chat(body, headers);
      await s.chat(body, headers);
      expect(s.calledWith(), name).toHaveLength(2);
      expect(s.cache.gets, name).toHaveLength(0);
      expect(s.cache.puts, name).toHaveLength(0);
    }
  });

  it("REQ-422: an external key's call through a cached route is never cached (D-1610)", async () => {
    const s = await setup({ cacheTtlMs: TTL, external: true });
    s.save([{ connection: 'a', model: 'vendor/smart' }], false, true);
    expect((await s.chat(call, allow)).status).toBe(200);
    await s.chat(call, allow);
    expect(s.calledWith()).toHaveLength(2);
    expect(s.cache.gets).toHaveLength(0);
    expect(s.cache.puts).toHaveLength(0);
  });

  it('REQ-422: a different response_format is a different entry', async () => {
    const s = await setup({ cacheTtlMs: TTL, answers: { a: ok('{"category":"refund"}') } });
    s.save([{ connection: 'a', model: 'vendor/smart' }], false, true);
    const formatted = { ...call, response_format: FORMAT };
    expect((await s.chat(formatted, allow)).headers['x-prism-cache']).toBe('miss');
    expect((await s.chat(formatted, allow)).headers['x-prism-cache']).toBe('hit');
    const other = {
      ...call,
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'triage', schema: { type: 'object', required: ['category'] } },
      },
    };
    expect((await s.chat(other, allow)).headers['x-prism-cache']).toBe('miss');
    expect((await s.chat(call, allow)).headers['x-prism-cache']).toBe('miss');
    expect(s.calledWith()).toHaveLength(3);
  });

  it("REQ-422: another key's or another workspace's identical call never gets this one's entry", async () => {
    const shared = fakeCache();
    const first = await setup({ cacheTtlMs: TTL, cache: shared });
    first.save([{ connection: 'a', model: 'vendor/smart' }], false, true);
    expect((await first.chat(call, allow)).headers['x-prism-cache']).toBe('miss');
    expect((await first.chat(call, allow)).headers['x-prism-cache']).toBe('hit');
    // Same workspace and route version, another key.
    const otherKey = await setup({ cacheTtlMs: TTL, cache: shared, keyId: 'k2' });
    otherKey.save([{ connection: 'a', model: 'vendor/smart' }], false, true);
    expect((await otherKey.chat(call, allow)).headers['x-prism-cache']).toBe('miss');
    // Another workspace with the same key id and route version 1.
    const otherWs = await setup({ cacheTtlMs: TTL, cache: shared, workspace: randomUUID() });
    otherWs.save([{ connection: 'a', model: 'vendor/smart' }], false, true);
    expect((await otherWs.chat(call, allow)).headers['x-prism-cache']).toBe('miss');
    expect(otherKey.calledWith()).toHaveLength(1);
    expect(otherWs.calledWith()).toHaveLength(1);
    expect(new Set(shared.puts.map((p) => p.entryHash)).size).toBe(3);
  });

  it('REQ-422: a streamed call through a cached route neither reads nor writes the cache', async () => {
    const s = await setup({ cacheTtlMs: TTL });
    s.save([{ connection: 'a', model: 'vendor/smart' }], false, true);
    await s.chat(call, allow);
    expect(s.cache.puts).toHaveLength(1);
    const gets = s.cache.gets.length;
    const streamed = await s.chat({ ...call, stream: true }, allow);
    expect(streamed.headers['x-prism-cache']).not.toBe('hit');
    expect(s.cache.gets).toHaveLength(gets);
    expect(s.cache.puts).toHaveLength(1);
  });

  it("REQ-422: a hit writes no replay entry for the step that got it (REQ-570's rows stay the step's own answers)", async () => {
    const s = await setup({ cacheTtlMs: TTL, answerReplay: true });
    s.save([{ connection: 'a', model: 'vendor/smart' }], false, true);
    const step = (key: string) => ({
      ...allow,
      'idempotency-key': key,
      'x-relay-call-phase': 'first',
    });
    expect((await s.chat(call, step('run_a:1'))).headers['x-prism-cache']).toBe('miss');
    // The first answer is kept twice: as run_a's replay row and as the route's cache entry.
    expect(s.cache.puts).toHaveLength(2);
    const hit = await s.chat(call, step('run_b:1'));
    expect(hit.headers['x-prism-cache']).toBe('hit');
    expect(hit.headers['x-prism-replay']).toBeUndefined();
    expect(s.cache.puts).toHaveLength(2);
    expect(s.calledWith()).toHaveLength(1);
  });

  it('REQ-422: a route answer is kept only when it finished with stop and, under a response_format, is JSON', async () => {
    const cases: [string, UpstreamResult, Record<string, unknown>, boolean][] = [
      ['stop', ok('plain'), call, true],
      ['length', ok('plain', 'length'), call, false],
      ['content_filter', ok('plain', 'content_filter'), call, false],
      [
        'no finish_reason',
        {
          kind: 'ok',
          body: { choices: [{ message: { content: 'x' } }] },
          usage: { prompt: 1, completion: 1 },
        },
        call,
        false,
      ],
      [
        'json under a format',
        ok('{"category":"refund"}'),
        { ...call, response_format: FORMAT },
        true,
      ],
      [
        'not json under a format',
        ok('Sure! {"category"'),
        { ...call, response_format: FORMAT },
        false,
      ],
    ];
    for (const [name, answer, body, kept] of cases) {
      const s = await setup({ cacheTtlMs: TTL, answers: { a: answer } });
      s.save([{ connection: 'a', model: 'vendor/smart' }], false, true);
      expect((await s.chat(body, allow)).status, name).toBe(200);
      expect(s.cache.puts, name).toHaveLength(kept ? 1 : 0);
      await s.chat(body, allow);
      expect(s.calledWith(), name).toHaveLength(kept ? 1 : 2);
    }
  });

  it('REQ-422: a new route version starts cold, and a different prompt or max_tokens is a different entry', async () => {
    const s = await setup({ cacheTtlMs: TTL });
    s.save([{ connection: 'a', model: 'vendor/smart' }], false, true);
    await s.chat(call, allow);
    s.save([{ connection: 'b', model: 'vendor/smart' }], false, true);
    const next = await s.chat(call, allow);
    expect(next.headers['x-prism-cache']).toBe('miss');
    expect(next.headers['x-prism-route-version']).toBe('2');
    // The old version's entry is still there for a caller that pins it.
    const pinned = await s.chat(call, { ...allow, 'x-prism-route-version': '1' });
    expect(pinned.headers['x-prism-cache']).toBe('hit');
    const other = await s.chat({ ...call, messages: [{ role: 'user', content: 'bye' }] }, allow);
    expect(other.headers['x-prism-cache']).toBe('miss');
    const shorter = await s.chat({ ...call, max_tokens: 50 }, allow);
    expect(shorter.headers['x-prism-cache']).toBe('miss');
    expect(s.calledWith().map((c) => c.who)).toEqual(['a', 'b', 'b', 'b']);
  });
});
