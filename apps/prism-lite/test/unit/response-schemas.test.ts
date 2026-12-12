import { randomUUID } from 'node:crypto';
import * as clients from '@relay/clients';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import { createConnectionHealth } from '../../src/domain/connection-health.js';
import type { ConnectionRepository } from '../../src/repositories/connection-repository.js';
import type { RouteRepository } from '../../src/repositories/route-repository.js';
import { createProviderConnections } from '../../src/services/provider-connections.js';
import { createRouteTester } from '../../src/services/route-test.js';
import { createWorkspaceRoutes } from '../../src/services/workspace-routes.js';

const workspace = 'ws_schemas';
const LEAK = 'sk-test-leak';
const unused = () => Promise.reject(new Error('unused'));
const internal = { error: { code: 'internal', message: 'internal error' } };

const connection = {
  id: randomUUID(),
  provider: 'example',
  baseUrl: 'https://models.example.com/v1',
  models: ['vendor/chat'],
  enabled: true,
  keyLastFour: 'abcd',
  keyFingerprint: 'a'.repeat(64),
};

function connections() {
  const repo: ConnectionRepository = {
    insert: unused,
    list: () => Promise.resolve([]),
    find: unused,
    setEnabled: unused,
    rotate: unused,
    revoke: unused,
    keys: unused,
    recordKeyError: unused,
  };
  return createProviderConnections({
    repo,
    cipher: clients.createLocalSecretCipher(Buffer.alloc(32, 9)),
    allowlist: [],
    probe: unused,
    complete: unused,
    newId: randomUUID,
    log: { warn: () => undefined },
  });
}

function routes(list: RouteRepository['list']) {
  const repo: RouteRepository = { list, history: unused, find: unused, add: unused };
  return createWorkspaceRoutes({ repo, models: unused });
}

function capture() {
  const lines: string[] = [];
  const logger = pino({ level: 'trace' }, { write: (line: string) => void lines.push(line) });
  return { lines, logger };
}

describe('admin response schemas (#430)', () => {
  it('REQ-411: a connection list body that drifts from the wire schema answers 500 without echoing it', async () => {
    const service = connections();
    // The fingerprint is a string, so this type-checks, but it breaks the wire schema's pattern.
    vi.spyOn(service, 'list').mockResolvedValue([
      { ...connection, keyFingerprint: LEAK, keyLastFour: LEAK },
    ]);
    const { lines, logger } = capture();
    const adminToken = randomUUID();
    const app = buildApp({
      logger,
      chat: { completions: vi.fn() },
      connections: { adminToken, service },
    });
    try {
      const reply = await app.inject({
        method: 'GET',
        url: `/admin/workspaces/${workspace}/connections`,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(reply.statusCode).toBe(500);
      expect(reply.json()).toMatchObject(internal);
      expect(reply.body).not.toContain(LEAK);
      const failed = lines.filter((l) => l.includes('provider connection request failed'));
      expect(failed).toHaveLength(1);
      expect(failed[0]).toContain('0.keyFingerprint:invalid_format');
      expect(lines.join('\n')).not.toContain(LEAK);
    } finally {
      await app.close();
    }
  });

  it('REQ-411: a body that matches its schema goes out unchanged', async () => {
    const service = connections();
    vi.spyOn(service, 'list').mockResolvedValue([connection]);
    const adminToken = randomUUID();
    const app = buildApp({
      logger: pino({ level: 'silent' }),
      chat: { completions: vi.fn() },
      connections: { adminToken, service },
    });
    try {
      const reply = await app.inject({
        method: 'GET',
        url: `/admin/workspaces/${workspace}/connections`,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(reply.statusCode).toBe(200);
      expect(reply.json()).toEqual([connection]);
    } finally {
      await app.close();
    }
  });

  it('REQ-415: a route list body that drifts answers 500 without echoing it, and a valid one is unchanged', async () => {
    const good = {
      alias: 'smart',
      version: 1,
      steps: [],
      retired: true,
      createdAt: '2026-12-07T23:00:00.000000Z',
    };
    const list = vi
      .fn<RouteRepository['list']>()
      .mockResolvedValueOnce([{ ...good, createdAt: LEAK }])
      .mockResolvedValueOnce([good]);
    const { lines, logger } = capture();
    const adminToken = randomUUID();
    const app = buildApp({
      logger,
      chat: { completions: vi.fn() },
      routes: { adminToken, service: routes(list) },
    });
    const request = () =>
      app.inject({
        method: 'GET',
        url: `/admin/workspaces/${workspace}/routes`,
        headers: { authorization: `Bearer ${adminToken}` },
      });
    try {
      const bad = await request();
      expect(bad.statusCode).toBe(500);
      expect(bad.json()).toMatchObject(internal);
      expect(bad.body).not.toContain(LEAK);
      const failed = lines.filter((l) => l.includes('workspace route request failed'));
      expect(failed).toHaveLength(1);
      expect(failed[0]).toContain('0.createdAt:invalid_format');
      expect(lines.join('\n')).not.toContain(LEAK);
      const ok = await request();
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toEqual([good]);
    } finally {
      await app.close();
    }
  });
});

const connectionId = connection.id;
const keyId = randomUUID();
const stamp = '2026-12-07T23:00:00.000000Z';
const step = { connectionId, model: 'vendor/chat', timeoutMs: 10_000, fallback: true };
const version = { alias: 'smart', version: 1, steps: [step], retired: false, createdAt: stamp };
const keyList = {
  connectionId,
  keys: [
    {
      id: keyId,
      state: 'current' as const,
      keyLastFour: 'abcd',
      keyFingerprint: 'a'.repeat(64),
      createdAt: stamp,
      revokedAt: null,
      lastError: null,
      lastErrorAt: null,
    },
  ],
};
const modelList = {
  connectionId,
  models: [
    {
      model: 'vendor/chat',
      structuredOutput: true,
      contextTokens: null,
      inputPerMillion: 100,
      outputPerMillion: 200,
    },
  ],
};
const change = {
  route: version,
  previousVersion: null,
  changes: [{ kind: 'added' as const, index: 0, step }],
};
const tested = {
  alias: 'smart',
  ok: true as const,
  status: 200,
  latencyMs: 12,
  connectionId,
  model: 'vendor/chat',
  fallback: false,
};
const testAnswer = { ...tested, answer: 'pong' };
const completeAnswer = {
  ...tested,
  text: 'hello',
  finishReason: 'stop',
  usage: { prompt: 3, completion: 2 },
};

function routeTester() {
  return createRouteTester({
    keys: { findById: unused },
    routes: { find: unused },
    gateway: { chat: unused },
    now: () => 0,
  });
}

interface Services {
  readonly conn: ReturnType<typeof connections>;
  readonly route: ReturnType<typeof routes>;
  readonly tester: ReturnType<typeof routeTester>;
}

interface Case {
  readonly name: string;
  readonly method: 'GET' | 'POST' | 'PUT';
  readonly path: string;
  readonly payload?: object;
  readonly body: unknown;
  /** Makes the service answer `body`; the fakes are real services with one method stubbed. */
  readonly arrange: (s: Services) => void;
}

const conn = `/connections/${connectionId}`;
const connectionCases: Case[] = [
  {
    name: 'connection list',
    method: 'GET',
    path: '/connections',
    body: [connection],
    arrange: (s) => void vi.spyOn(s.conn, 'list').mockResolvedValue([connection]),
  },
  {
    name: 'connection register',
    method: 'POST',
    path: '/connections',
    payload: {
      provider: 'example',
      baseUrl: connection.baseUrl,
      models: connection.models,
      apiKey: randomUUID(),
    },
    body: connection,
    arrange: (s) => void vi.spyOn(s.conn, 'register').mockResolvedValue(connection),
  },
  {
    name: 'connection test',
    method: 'POST',
    path: `${conn}/test`,
    body: { ok: true },
    arrange: (s) => void vi.spyOn(s.conn, 'test').mockResolvedValue({ ok: true }),
  },
  {
    name: 'connection enabled',
    method: 'PUT',
    path: `${conn}/enabled`,
    payload: { enabled: false },
    body: { ...connection, enabled: false },
    arrange: (s) =>
      void vi.spyOn(s.conn, 'setEnabled').mockResolvedValue({ ...connection, enabled: false }),
  },
  {
    name: 'connection models',
    method: 'GET',
    path: `${conn}/models`,
    body: modelList,
    arrange: (s) => void vi.spyOn(s.conn, 'models').mockResolvedValue(modelList),
  },
  {
    name: 'connection keys',
    method: 'GET',
    path: `${conn}/keys`,
    body: keyList,
    arrange: (s) => void vi.spyOn(s.conn, 'keys').mockResolvedValue(keyList),
  },
  {
    name: 'connection key rotate',
    method: 'POST',
    path: `${conn}/keys`,
    payload: { apiKey: randomUUID() },
    body: keyList,
    arrange: (s) => void vi.spyOn(s.conn, 'rotate').mockResolvedValue(keyList),
  },
  {
    name: 'connection key revoke',
    method: 'POST',
    path: `${conn}/keys/${keyId}/revoke`,
    body: keyList,
    arrange: (s) => void vi.spyOn(s.conn, 'revoke').mockResolvedValue(keyList),
  },
];

const history = { alias: 'smart', versions: [version] };
const routeCases: Case[] = [
  {
    name: 'route list',
    method: 'GET',
    path: '/routes',
    body: [version],
    arrange: (s) => void vi.spyOn(s.route, 'list').mockResolvedValue([version]),
  },
  {
    name: 'route history',
    method: 'GET',
    path: '/routes/smart',
    body: history,
    arrange: (s) => void vi.spyOn(s.route, 'history').mockResolvedValue(history),
  },
  {
    name: 'route save',
    method: 'POST',
    path: '/routes/smart',
    payload: { steps: [step] },
    body: change,
    arrange: (s) => void vi.spyOn(s.route, 'save').mockResolvedValue(change),
  },
  {
    name: 'route retire',
    method: 'POST',
    path: '/routes/smart/retire',
    payload: {},
    body: change,
    arrange: (s) => void vi.spyOn(s.route, 'retire').mockResolvedValue(change),
  },
  {
    name: 'route test',
    method: 'POST',
    path: '/routes/smart/test',
    body: testAnswer,
    arrange: (s) => void vi.spyOn(s.tester, 'test').mockResolvedValue(testAnswer),
  },
  {
    name: 'route complete',
    method: 'POST',
    path: '/routes/smart/complete',
    payload: { messages: [{ role: 'user', content: 'hi' }], maxTokens: 16, temperature: 0 },
    body: completeAnswer,
    arrange: (s) => void vi.spyOn(s.tester, 'complete').mockResolvedValue(completeAnswer),
  },
];

async function answer(c: Case, health?: ReturnType<typeof createConnectionHealth>) {
  const services: Services = {
    conn: connections(),
    route: routes(() => Promise.resolve([])),
    tester: routeTester(),
  };
  c.arrange(services);
  const adminToken = randomUUID();
  const app = buildApp({
    logger: pino({ level: 'silent' }),
    chat: { completions: vi.fn() },
    connections: {
      adminToken,
      service: services.conn,
      ...(health === undefined ? {} : { health }),
    },
    routes: { adminToken, service: services.route, tester: services.tester },
  });
  try {
    const reply = await app.inject({
      method: c.method,
      url: `/admin/workspaces/${workspace}${c.path}`,
      headers: { authorization: `Bearer ${adminToken}` },
      ...(c.payload === undefined ? {} : { payload: c.payload }),
    });
    const json: unknown = reply.json();
    return { status: reply.statusCode, json };
  } finally {
    await app.close();
  }
}

describe('every schema-declared admin answer (#430)', () => {
  it.each(connectionCases.map((c) => [c.name, c] as const))(
    'REQ-411: %s answers its valid body through the schema',
    async (_name, c) => {
      expect(await answer(c)).toEqual({ status: 200, json: c.body });
    },
  );

  it.each(routeCases.map((c) => [c.name, c] as const))(
    'REQ-415: %s answers its valid body through the schema',
    async (_name, c) => {
      expect(await answer(c)).toEqual({ status: 200, json: c.body });
    },
  );

  const healthCase = (body: unknown): Case => ({
    name: 'health',
    method: 'GET',
    path: '/connections/health',
    body,
    arrange: () => undefined,
  });

  it('REQ-421: /health with no snapshot answers the connections-off fallback', async () => {
    const fallback = { breaker: false, windowMs: 300_000, connections: [] };
    expect(await answer(healthCase(fallback))).toEqual({ status: 200, json: fallback });
  });

  it('REQ-421: /health answers a real health snapshot through the schema', async () => {
    let clock = 0;
    const health = createConnectionHealth(
      { trip: true, failures: 2, coolDownMs: 30_000, windowMs: 300_000 },
      () => clock,
    );
    health.record(workspace, connectionId, 'ok', 40, false);
    clock = 1_000;
    health.record(workspace, connectionId, 'failed', 90, false);
    const snapshot = health.snapshot(workspace);
    expect(snapshot.connections).toHaveLength(1);
    expect(await answer(healthCase(snapshot), health)).toEqual({ status: 200, json: snapshot });
  });
});
