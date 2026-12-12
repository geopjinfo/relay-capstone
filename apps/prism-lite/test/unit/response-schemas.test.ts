import { randomUUID } from 'node:crypto';
import * as clients from '@relay/clients';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import type { ConnectionRepository } from '../../src/repositories/connection-repository.js';
import type { RouteRepository } from '../../src/repositories/route-repository.js';
import { createProviderConnections } from '../../src/services/provider-connections.js';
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
      expect(lines.join('\n')).not.toContain(LEAK);
      const ok = await request();
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toEqual([good]);
    } finally {
      await app.close();
    }
  });
});
