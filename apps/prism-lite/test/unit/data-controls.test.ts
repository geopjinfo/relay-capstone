import { randomUUID } from 'node:crypto';
import * as clients from '@relay/clients';
import { describe, expect, it, vi } from 'vitest';
import { dataControlsOf, missedRequirement } from '../../src/domain/data-controls.js';
import type {
  ConnectionRepository,
  StoredConnection,
} from '../../src/repositories/connection-repository.js';
import type { AddOutcome, RouteRepository } from '../../src/repositories/route-repository.js';
import { createGatewayService } from '../../src/services/gateway-service.js';
import type { UpstreamResult } from '../../src/services/ports.js';
import { createProviderConnections } from '../../src/services/provider-connections.js';
import { createWorkspaceRoutes } from '../../src/services/workspace-routes.js';
import { fakeKeys, fakeMeter, KEY, memoryLog, scriptedUpstream, VKEY } from '../support/fakes.js';

const workspace = randomUUID();
const EU = 'https://eu.models.example.com/v1';
const US = 'https://us.models.example.com/v1';
const ROUTER = 'https://openrouter.ai/api/v1';
const price = { inputPerMillion: 1, outputPerMillion: 1, structuredOutput: true };
const pin = (zdr?: boolean) => ({
  only: ['vendor-a'],
  allow_fallbacks: false,
  data_collection: 'deny',
  ...(zdr === undefined ? {} : { zdr }),
});
const NONE = { region: null, zeroRetention: false, dataCollection: null };

function allowlistOf(euRetention = true): clients.ProviderAllowlist {
  return clients.ProviderAllowlist.parse([
    {
      provider: 'eu-host',
      baseUrl: EU,
      prices: { smart: price },
      dataControls: { region: 'eu', zeroRetention: euRetention },
    },
    { provider: 'us-host', baseUrl: US, prices: { smart: price } },
    { provider: 'router', baseUrl: ROUTER, prices: { smart: price }, routing: pin(true) },
  ]);
}

function connections(allowlist: clients.ProviderAllowlist) {
  const rows: StoredConnection[] = [];
  const repo: ConnectionRepository = {
    insert: (row) => {
      rows.push({ ...row, currentRevoked: false, previous: null });
      return Promise.resolve(true);
    },
    list: (scope) => Promise.resolve(rows.filter((r) => r.workspaceId === scope)),
    find: (scope, id) => Promise.resolve(rows.find((r) => r.workspaceId === scope && r.id === id)),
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
  const complete = vi.fn<(base: string) => Promise<UpstreamResult>>((base) =>
    Promise.resolve({
      kind: 'ok',
      body: { choices: [{ message: { role: 'assistant', content: base } }] },
      usage: { prompt: 1, completion: 1 },
    }),
  );
  const service = createProviderConnections({
    repo,
    cipher: clients.createLocalSecretCipher(Buffer.alloc(32, 9)),
    allowlist,
    probe: () => Promise.resolve(true),
    complete,
    newId: randomUUID,
    log: { warn: () => undefined },
  });
  const register = async (provider: string, baseUrl: string) => {
    const created = await service.register(workspace, {
      provider,
      baseUrl,
      models: ['smart'],
      apiKey: `sk-${randomUUID()}`,
    });
    const id = created?.id ?? '';
    await service.setEnabled(workspace, id, true);
    return id;
  };
  return { service, complete, register };
}

function memoryRoutes(): RouteRepository & { saved: clients.RouteVersion[] } {
  const saved: clients.RouteVersion[] = [];
  const latest = () => saved.at(-1);
  return {
    saved,
    list: () => Promise.resolve(saved),
    history: () => Promise.resolve(saved.length === 0 ? undefined : saved),
    find: () => Promise.resolve(latest()),
    add: (_ws, alias, steps, _expected, requires): Promise<AddOutcome> => {
      const previous = latest() ?? null;
      const route: clients.RouteVersion = {
        alias,
        version: (previous?.version ?? 0) + 1,
        steps: [...steps],
        ...(requires === undefined ? {} : { requires }),
        retired: steps.length === 0,
        createdAt: '2026-12-08T12:00:00.000000Z',
      };
      saved.push(route);
      return Promise.resolve({ kind: 'ok', route, previous });
    },
  };
}

const step = (connectionId: string) => ({
  connectionId,
  model: 'smart',
  timeoutMs: 5_000,
  fallback: true,
});

describe('data controls per connection (REQ-420)', () => {
  it('REQ-420: controls come from the operator allowlist; OpenRouter denies collection and retains only without zdr', () => {
    const [eu, us, router] = allowlistOf();
    expect(dataControlsOf(eu)).toEqual({ region: 'eu', zeroRetention: true, dataCollection: null });
    expect(dataControlsOf(us)).toEqual(NONE);
    expect(dataControlsOf(router)).toEqual({
      region: null,
      zeroRetention: true,
      dataCollection: 'deny',
    });
    const [plainRouter] = clients.ProviderAllowlist.parse([
      { provider: 'router', baseUrl: ROUTER, prices: { smart: price }, routing: pin() },
    ]);
    expect(dataControlsOf(plainRouter)).toMatchObject({ zeroRetention: false });
    // An entry the operator removed offers nothing.
    expect(dataControlsOf(undefined)).toEqual(NONE);
  });

  it('REQ-420: OpenRouter retention is set only through its zdr pin, and a region must be a known one', () => {
    const router = {
      provider: 'router',
      baseUrl: ROUTER,
      prices: { smart: price },
      routing: pin(),
      dataControls: { zeroRetention: true },
    };
    expect(clients.ProviderAllowlist.safeParse([router]).success).toBe(false);
    expect(
      clients.ProviderAllowlist.safeParse([
        { provider: 'x', baseUrl: EU, prices: { smart: price }, dataControls: { region: 'mars' } },
      ]).success,
    ).toBe(false);
  });

  it('REQ-420: a requirement names what a connection misses, and none means anything goes', () => {
    const eu = { region: 'eu' as const, zeroRetention: false, dataCollection: null };
    expect(missedRequirement(eu, undefined)).toBeUndefined();
    expect(missedRequirement(eu, {})).toBeUndefined();
    expect(missedRequirement(eu, { region: 'eu' })).toBeUndefined();
    expect(missedRequirement(eu, { region: 'us' })).toBe('region');
    expect(missedRequirement(eu, { region: 'eu', zeroRetention: true })).toBe('zero_retention');
    expect(missedRequirement(NONE, { region: 'eu' })).toBe('region');
  });

  it('REQ-420: each connection and its catalog show the controls', async () => {
    const c = connections(allowlistOf());
    const eu = await c.register('eu-host', EU);
    const us = await c.register('us-host', US);
    const listed = await c.service.list(workspace);
    expect(listed.find((x) => x.id === eu)?.dataControls).toEqual({
      region: 'eu',
      zeroRetention: true,
      dataCollection: null,
    });
    expect(listed.find((x) => x.id === us)?.dataControls).toEqual(NONE);
    expect((await c.service.models(workspace, eu))?.dataControls).toMatchObject({ region: 'eu' });
    expect(clients.ProviderConnectionList.parse(listed)).toHaveLength(2);
  });

  it('REQ-420: a route that requires EU only or no retention refuses a step whose connection does not qualify, and stores the requirement', async () => {
    const c = connections(allowlistOf(false));
    const eu = await c.register('eu-host', EU);
    const us = await c.register('us-host', US);
    const repo = memoryRoutes();
    const routes = createWorkspaceRoutes({
      repo,
      models: (ws, id) => c.service.models(ws, id),
    });
    expect(
      await routes.save(workspace, 'eu', {
        steps: [step(eu), step(us)],
        requires: { region: 'eu' },
      }),
    ).toEqual({ kind: 'invalid_step', index: 1, reason: 'data_controls' });
    expect(
      await routes.save(workspace, 'eu', { steps: [step(eu)], requires: { zeroRetention: true } }),
    ).toEqual({ kind: 'invalid_step', index: 0, reason: 'data_controls' });
    expect(repo.saved).toHaveLength(0);

    const saved = await routes.save(workspace, 'eu', {
      steps: [step(eu)],
      requires: { region: 'eu' },
    });
    expect(saved).toMatchObject({ route: { version: 1, requires: { region: 'eu' } } });
    // Without a requirement, any of the workspace's connections may serve.
    expect(await routes.save(workspace, 'any', { steps: [step(eu), step(us)] })).toMatchObject({
      route: { steps: [step(eu), step(us)] },
    });
  });

  it('REQ-420: the route contract takes EU or US only and no-retention as true only', () => {
    const steps = [step(randomUUID())];
    expect(clients.RouteInput.safeParse({ steps, requires: { region: 'eu' } }).success).toBe(true);
    expect(clients.RouteInput.safeParse({ steps, requires: { region: 'global' } }).success).toBe(
      false,
    );
    expect(
      clients.RouteInput.safeParse({ steps, requires: { zeroRetention: false } }).success,
    ).toBe(false);
    expect(clients.RouteInput.safeParse({ steps, requires: { other: 1 } }).success).toBe(false);
  });

  it('REQ-420: a call skips a step whose connection no longer qualifies and moves on down the chain', async () => {
    // The route was saved while both qualified; the operator then dropped the EU host's retention.
    const c = connections(allowlistOf(false));
    const eu = await c.register('eu-host', EU);
    const router = await c.register('router', ROUTER);
    const route: clients.RouteVersion = {
      alias: 'private',
      version: 2,
      steps: [step(eu), step(router)],
      requires: { zeroRetention: true },
      retired: false,
      createdAt: '2026-12-08T12:00:00.000000Z',
    };
    const lines: Record<string, unknown>[] = [];
    const gateway = createGatewayService(
      { attemptTimeoutMs: 10_000, minAttemptMs: 100, defaultMaxTokens: 100, holdGraceMs: 30_000 },
      {
        connections: c.service,
        routes: { find: () => Promise.resolve(route) },
        keys: fakeKeys({ [KEY]: { ...VKEY, workspaceId: workspace, allowedModels: ['private'] } }),
        meter: fakeMeter(),
        requests: memoryLog(),
        upstream: scriptedUpstream([]),
        log: {
          warn: () => undefined,
          info: (fields) => {
            lines.push(fields);
          },
        },
        newId: randomUUID,
        now: () => 0,
      },
    );
    const reply = await gateway.chat({
      apiKey: KEY,
      model: 'private',
      messages: [{ content: 'hi' }],
      maxTokens: 10,
      body: { messages: [{ role: 'user', content: 'hi' }] },
      deadlineMs: undefined,
      idempotencyKey: undefined,
      traceId: undefined,
      otelTraceId: undefined,
    });
    expect(reply.status).toBe(200);
    expect(c.complete.mock.calls.map(([base]) => base)).toEqual([ROUTER]);
    expect(lines).toContainEqual(
      expect.objectContaining({ route: 'private', route_step: 0, reason: 'data_controls' }),
    );
  });
});
