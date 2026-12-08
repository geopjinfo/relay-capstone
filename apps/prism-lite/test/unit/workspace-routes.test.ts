import { randomUUID } from 'node:crypto';
import * as clients from '@relay/clients';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import { diffRoute } from '../../src/domain/route-diff.js';
import {
  type AddOutcome,
  MAX_ROUTES_PER_WORKSPACE,
  MAX_VERSIONS_PER_ROUTE,
  type RouteRepository,
} from '../../src/repositories/route-repository.js';
import { createWorkspaceRoutes } from '../../src/services/workspace-routes.js';

const workspace = 'ws_routes';
const connA = randomUUID();
const connB = randomUUID();
const step = (connectionId: string, model: string, timeoutMs = 10_000, fallback = true) => ({
  connectionId,
  model,
  timeoutMs,
  fallback,
});
const catalog = (connectionId: string): clients.ProviderModelList => ({
  connectionId,
  models: [
    {
      model: 'smart',
      structuredOutput: true,
      contextTokens: null,
      inputPerMillion: 1,
      outputPerMillion: 1,
    },
    {
      model: 'fast',
      structuredOutput: true,
      contextTokens: null,
      inputPerMillion: 1,
      outputPerMillion: 1,
    },
    {
      model: 'plain',
      structuredOutput: false,
      contextTokens: null,
      inputPerMillion: 1,
      outputPerMillion: 1,
    },
  ],
});

/** Versions in memory with the repository's rules, so the service and routes run unchanged. */
function memoryRepo(): RouteRepository & { rows: clients.RouteVersion[] } {
  const rows: clients.RouteVersion[] = [];
  const latest = (alias: string) =>
    rows.filter((r) => r.alias === alias).sort((a, b) => b.version - a.version)[0];
  return {
    rows,
    list: () =>
      Promise.resolve(
        [...new Set(rows.map((r) => r.alias))].sort().flatMap((a) => latest(a) ?? []),
      ),
    history: (_ws, alias) => {
      const versions = rows.filter((r) => r.alias === alias).sort((a, b) => b.version - a.version);
      return Promise.resolve(versions.length === 0 ? undefined : versions);
    },
    find: (_ws, alias, version) =>
      Promise.resolve(
        version === undefined
          ? latest(alias)
          : rows.find((r) => r.alias === alias && r.version === version),
      ),
    add: (_ws, alias, steps, expectedVersion, _requires, cache): Promise<AddOutcome> => {
      const previous = latest(alias) ?? null;
      const current = previous?.version ?? 0;
      if (expectedVersion !== undefined && expectedVersion !== current)
        return Promise.resolve({ kind: 'conflict', latest: current });
      if (steps.length === 0 && (previous === null || previous.retired))
        return Promise.resolve({ kind: 'not_found' });
      if (current >= MAX_VERSIONS_PER_ROUTE) return Promise.resolve({ kind: 'version_limit' });
      if (previous === null && new Set(rows.map((r) => r.alias)).size >= MAX_ROUTES_PER_WORKSPACE)
        return Promise.resolve({ kind: 'route_limit' });
      const route = {
        alias,
        version: current + 1,
        steps: [...steps],
        ...(steps.length > 0 && cache === true ? { cache: true as const } : {}),
        retired: steps.length === 0,
        createdAt: '2026-12-07T23:00:00.000000Z',
      };
      rows.push(route);
      return Promise.resolve({ kind: 'ok', route, previous });
    },
  };
}

function service() {
  const repo = memoryRepo();
  const models = vi.fn((ws: string, id: string) =>
    Promise.resolve(ws === workspace && (id === connA || id === connB) ? catalog(id) : undefined),
  );
  return { repo, models, routes: createWorkspaceRoutes({ repo, models }) };
}

describe('workspace routes (REQ-415 part one)', () => {
  it('REQ-415: a route is an ordered chain of connection and model steps, each with a timeout and a fallback toggle, saved as numbered versions', async () => {
    const { routes } = service();
    const first = await routes.save(workspace, 'smart', {
      steps: [step(connA, 'smart', 20_000, true), step(connB, 'smart', 30_000, false)],
    });
    expect(first).toMatchObject({
      route: { alias: 'smart', version: 1, retired: false },
      previousVersion: null,
    });
    const second = await routes.save(workspace, 'smart', {
      steps: [step(connB, 'smart', 30_000, false)],
      expectedVersion: 1,
    });
    expect(second).toMatchObject({ route: { version: 2 }, previousVersion: 1 });
    expect((await routes.history(workspace, 'smart'))?.versions.map((v) => v.version)).toEqual([
      2, 1,
    ]);
    expect(await routes.list(workspace)).toHaveLength(1);
  });

  it('REQ-415: each change comes with a step diff against the version it replaced', () => {
    const a = step(connA, 'smart');
    const b = step(connB, 'smart');
    const c = step(connA, 'fast');
    expect(diffRoute([], [a])).toEqual([{ kind: 'added', index: 0, step: a }]);
    // Adding at the top moves nothing else.
    expect(diffRoute([a, b], [c, a, b])).toEqual([{ kind: 'added', index: 0, step: c }]);
    expect(diffRoute([a, b], [b, a])).toEqual([
      { kind: 'moved', from: 1, to: 0, step: b },
      { kind: 'moved', from: 0, to: 1, step: a },
    ]);
    const slower = { ...a, timeoutMs: 60_000 };
    expect(diffRoute([a, b], [slower])).toEqual([
      { kind: 'changed', index: 0, from: a, to: slower },
      { kind: 'removed', index: 1, step: b },
    ]);
  });

  it('REQ-415: a step must name a connection of this workspace and one of its models with structured output', async () => {
    const { routes, repo } = service();
    const other = randomUUID();
    expect(
      await routes.save(workspace, 'x', { steps: [step(connA, 'smart'), step(other, 'smart')] }),
    ).toEqual({
      kind: 'invalid_step',
      index: 1,
      reason: 'unknown_connection',
    });
    expect(await routes.save('ws_other', 'x', { steps: [step(connA, 'smart')] })).toMatchObject({
      reason: 'unknown_connection',
    });
    expect(await routes.save(workspace, 'x', { steps: [step(connA, 'gone')] })).toMatchObject({
      reason: 'unknown_model',
    });
    expect(await routes.save(workspace, 'x', { steps: [step(connA, 'plain')] })).toMatchObject({
      reason: 'no_structured_output',
    });
    expect(repo.rows).toHaveLength(0);
  });

  it('REQ-415: an edit from a stale version is a conflict, and retiring keeps the history', async () => {
    const { routes } = service();
    await routes.save(workspace, 'eu-only', { steps: [step(connA, 'smart')] });
    expect(
      await routes.save(workspace, 'eu-only', {
        steps: [step(connB, 'smart')],
        expectedVersion: 0,
      }),
    ).toEqual({
      kind: 'conflict',
      latest: 1,
    });
    const retired = await routes.retire(workspace, 'eu-only', { expectedVersion: 1 });
    expect(retired).toMatchObject({ route: { version: 2, retired: true, steps: [] } });
    expect(await routes.retire(workspace, 'eu-only', {})).toEqual({ kind: 'not_found' });
    expect(await routes.retire(workspace, 'never', {})).toEqual({ kind: 'not_found' });
    expect((await routes.history(workspace, 'eu-only'))?.versions).toHaveLength(2);
    // A retired route can be brought back as a new version.
    expect(await routes.save(workspace, 'eu-only', { steps: [step(connA, 'fast')] })).toMatchObject(
      {
        route: { version: 3, retired: false },
      },
    );
  });

  it('REQ-422: a save keeps the cache choice on its version, and a retirement or a plain save turns it off', async () => {
    const { routes, repo } = service();
    const cached = await routes.save(workspace, 'smart', {
      steps: [step(connA, 'smart')],
      cache: true,
    });
    expect(cached).toMatchObject({ route: { version: 1, cache: true } });
    const plain = await routes.save(workspace, 'smart', {
      steps: [step(connA, 'smart')],
      cache: false,
    });
    expect(plain).toMatchObject({ route: { version: 2 } });
    await routes.retire(workspace, 'smart', {});
    expect(repo.rows.map((r) => r.cache ?? false)).toEqual([true, false, false]);
    expect(
      clients.RouteInput.safeParse({ steps: [step(connA, 'smart')], cache: 'yes' }).success,
    ).toBe(false);
  });

  it('REQ-422: a route that requires zero retention refuses the cache, and stores nothing', async () => {
    const { routes, repo, models } = service();
    expect(
      await routes.save(workspace, 'private', {
        steps: [step(connA, 'smart')],
        requires: { zeroRetention: true },
        cache: true,
      }),
    ).toEqual({ kind: 'cache_zero_retention' });
    expect(repo.rows).toHaveLength(0);
    expect(models).not.toHaveBeenCalled();
  });

  it('REQ-415: route names and steps are checked before anything is stored', () => {
    expect(clients.RouteAlias.safeParse('eu-only').success).toBe(true);
    for (const bad of ['Fast', 'a/b', '1st', '', 'x'.repeat(41)]) {
      expect(clients.RouteAlias.safeParse(bad).success, bad).toBe(false);
    }
    const ok = { steps: [step(connA, 'smart')] };
    expect(clients.RouteInput.safeParse(ok).success).toBe(true);
    for (const bad of [
      { steps: [] },
      { steps: Array.from({ length: 9 }, (_, i) => step(connA, `m${String(i)}`)) },
      { steps: [step(connA, 'smart'), step(connA, 'smart')] },
      { steps: [step(connA, 'smart', 999)] },
      { steps: [step(connA, 'smart', 120_001)] },
      { steps: [{ ...step(connA, 'smart'), extra: 1 }] },
    ]) {
      expect(clients.RouteInput.safeParse(bad).success).toBe(false);
    }
  });

  it('REQ-415: the admin routes list, read, save and retire routes under the admin token with the documented statuses', async () => {
    const { routes } = service();
    const adminToken = randomUUID();
    const app = buildApp({
      logger: pino({ level: 'silent' }),
      chat: { completions: vi.fn() },
      routes: { adminToken, service: routes },
    });
    const headers = { authorization: `Bearer ${adminToken}` };
    const url = `/admin/workspaces/${workspace}/routes`;
    try {
      expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
      const saved = await app.inject({
        method: 'POST',
        url: `${url}/smart`,
        headers,
        payload: { steps: [step(connA, 'smart')] },
      });
      expect(saved.statusCode, saved.body).toBe(200);
      expect(clients.RouteChange.parse(saved.json()).route.version).toBe(1);
      expect(saved.headers['cache-control']).toBe('no-store');
      const listed = await app.inject({ method: 'GET', url, headers });
      expect(clients.RouteList.parse(listed.json())).toHaveLength(1);
      const history = await app.inject({ method: 'GET', url: `${url}/smart`, headers });
      expect(clients.RouteHistory.parse(history.json()).versions).toHaveLength(1);
      const stale = await app.inject({
        method: 'POST',
        url: `${url}/smart`,
        headers,
        payload: { steps: [step(connB, 'smart')], expectedVersion: 0 },
      });
      expect(stale.statusCode).toBe(409);
      expect(stale.json()).toMatchObject({
        error: { code: 'route_version_conflict', latestVersion: 1 },
      });
      const badStep = await app.inject({
        method: 'POST',
        url: `${url}/smart`,
        headers,
        payload: { steps: [step(connA, 'plain')] },
      });
      expect(badStep.statusCode).toBe(400);
      expect(badStep.json()).toMatchObject({
        error: { code: 'invalid_route_step', index: 0, reason: 'no_structured_output' },
      });
      // REQ-422: a route that must leave nothing behind can't keep answers in the cache.
      const keeps = await app.inject({
        method: 'POST',
        url: `${url}/smart`,
        headers,
        payload: { steps: [step(connA, 'smart')], requires: { zeroRetention: true }, cache: true },
      });
      expect(keeps.statusCode).toBe(400);
      expect(keeps.json()).toMatchObject({ error: { code: 'route_cache_zero_retention' } });
      expect(
        (await app.inject({ method: 'POST', url: `${url}/Bad`, headers, payload: { steps: [] } }))
          .statusCode,
      ).toBe(400);
      expect((await app.inject({ method: 'GET', url: `${url}/missing`, headers })).statusCode).toBe(
        404,
      );
      const retired = await app.inject({
        method: 'POST',
        url: `${url}/smart/retire`,
        headers,
        payload: {},
      });
      expect(retired.statusCode, retired.body).toBe(200);
      expect(
        (await app.inject({ method: 'POST', url: `${url}/smart/retire`, headers, payload: {} }))
          .statusCode,
      ).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('REQ-415: a new route past 100 per workspace or a version past 1000 answers 409', async () => {
    const { repo, routes } = service();
    const adminToken = randomUUID();
    const app = buildApp({
      logger: pino({ level: 'silent' }),
      chat: { completions: vi.fn() },
      routes: { adminToken, service: routes },
    });
    const headers = { authorization: `Bearer ${adminToken}` };
    const url = `/admin/workspaces/${workspace}/routes`;
    const version = (alias: string, n: number, retired = false): clients.RouteVersion => ({
      alias,
      version: n,
      steps: retired ? [] : [step(connA, 'smart')],
      retired,
      createdAt: '2026-12-07T23:00:00.000000Z',
    });
    try {
      repo.rows.push(version('full', MAX_VERSIONS_PER_ROUTE));
      const tooMany = await app.inject({
        method: 'POST',
        url: `${url}/full`,
        headers,
        payload: { steps: [step(connB, 'smart')] },
      });
      expect(tooMany.statusCode).toBe(409);
      expect(tooMany.json()).toMatchObject({ error: { code: 'route_version_limit' } });

      // Retired names keep their place toward the limit.
      for (let i = 1; i < MAX_ROUTES_PER_WORKSPACE; i += 1) {
        repo.rows.push(version(`r${String(i)}`, 1, i % 2 === 0));
      }
      const oneMore = await app.inject({
        method: 'POST',
        url: `${url}/one-more`,
        headers,
        payload: { steps: [step(connA, 'smart')] },
      });
      expect(oneMore.statusCode).toBe(409);
      expect(oneMore.json()).toMatchObject({ error: { code: 'route_limit' } });
    } finally {
      await app.close();
    }
  });

  it('REQ-415: a connection id is taken in lowercase only, so one step cannot appear twice in two cases', () => {
    const upper = connA.toUpperCase();
    expect(clients.RouteStep.safeParse(step(upper, 'smart')).success).toBe(false);
    expect(clients.RouteStep.safeParse(step(connA, 'smart')).success).toBe(true);
  });
});

describe('route test admin route (REQ-426 part one)', () => {
  it('REQ-426: POST .../routes/{alias}/test runs the tester under the admin token; no run key is 409, no live route 404', async () => {
    const { routes } = service();
    const adminToken = randomUUID();
    const result = {
      alias: 'smart',
      ok: true as const,
      status: 200,
      latencyMs: 12,
      connectionId: connA,
      model: 'vendor/smart',
      fallback: false,
      answer: 'ready',
    };
    const test = vi.fn((ws: string, alias: string) =>
      Promise.resolve(
        ws !== workspace
          ? { kind: 'run_key_missing' as const }
          : alias === 'gone'
            ? { kind: 'not_found' as const }
            : result,
      ),
    );
    const app = buildApp({
      logger: pino({ level: 'silent' }),
      chat: { completions: vi.fn() },
      routes: { adminToken, service: routes, tester: { test, complete: vi.fn() } },
    });
    const headers = { authorization: `Bearer ${adminToken}` };
    const at = (ws: string, alias: string) => `/admin/workspaces/${ws}/routes/${alias}/test`;
    try {
      expect((await app.inject({ method: 'POST', url: at(workspace, 'smart') })).statusCode).toBe(
        401,
      );
      const ok = await app.inject({ method: 'POST', url: at(workspace, 'smart'), headers });
      expect(ok.statusCode, ok.body).toBe(200);
      expect(ok.json()).toEqual(result);
      expect(test).toHaveBeenCalledWith(workspace, 'smart');
      const missing = await app.inject({ method: 'POST', url: at('ws_none', 'smart'), headers });
      expect(missing.statusCode).toBe(409);
      expect(missing.json()).toMatchObject({ error: { code: 'run_key_missing' } });
      const gone = await app.inject({ method: 'POST', url: at(workspace, 'gone'), headers });
      expect(gone.statusCode).toBe(404);
      expect(gone.json()).toMatchObject({ error: { code: 'not_found' } });
      expect(
        (await app.inject({ method: 'POST', url: at(workspace, 'Bad'), headers })).statusCode,
      ).toBe(400);
      expect(test).toHaveBeenCalledTimes(3);
    } finally {
      await app.close();
    }
  });

  it('REQ-426: without a tester there is no test route', async () => {
    const { routes } = service();
    const adminToken = randomUUID();
    const app = buildApp({
      logger: pino({ level: 'silent' }),
      chat: { completions: vi.fn() },
      routes: { adminToken, service: routes },
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/admin/workspaces/${workspace}/routes/smart/test`,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(res.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});

describe('route completion admin route (REQ-338 part one)', () => {
  it('REQ-338: POST .../routes/{alias}/complete checks the body and token, then answers as the tester does', async () => {
    const { routes } = service();
    const adminToken = randomUUID();
    const result = {
      alias: 'smart',
      ok: true as const,
      status: 200,
      latencyMs: 9,
      connectionId: connA,
      model: 'vendor/smart',
      fallback: false,
      text: '{"category":"refund"}',
      finishReason: 'stop',
      usage: { prompt: 20, completion: 6 },
    };
    const complete = vi.fn((ws: string, alias: string) =>
      Promise.resolve(
        ws !== workspace
          ? { kind: 'run_key_missing' as const }
          : alias === 'gone'
            ? { kind: 'not_found' as const }
            : result,
      ),
    );
    const app = buildApp({
      logger: pino({ level: 'silent' }),
      chat: { completions: vi.fn() },
      routes: { adminToken, service: routes, tester: { test: vi.fn(), complete } },
    });
    const headers = { authorization: `Bearer ${adminToken}` };
    const at = (ws: string, alias: string) => `/admin/workspaces/${ws}/routes/${alias}/complete`;
    const payload = {
      messages: [{ role: 'user', content: 'A refund, please' }],
      maxTokens: 256,
      temperature: 0,
    };
    try {
      expect(
        (await app.inject({ method: 'POST', url: at(workspace, 'smart'), payload })).statusCode,
      ).toBe(401);
      const ok = await app.inject({
        method: 'POST',
        url: at(workspace, 'smart'),
        headers,
        payload,
      });
      expect(ok.statusCode, ok.body).toBe(200);
      expect(ok.json()).toEqual(result);
      expect(complete).toHaveBeenCalledWith(workspace, 'smart', payload);
      const missing = await app.inject({
        method: 'POST',
        url: at('ws_none', 'smart'),
        headers,
        payload,
      });
      expect(missing.statusCode).toBe(409);
      const gone = await app.inject({
        method: 'POST',
        url: at(workspace, 'gone'),
        headers,
        payload,
      });
      expect(gone.statusCode).toBe(404);
      for (const bad of [
        { ...payload, messages: [] },
        { ...payload, maxTokens: 0 },
        { ...payload, temperature: 3 },
        { ...payload, stream: true },
        {
          ...payload,
          messages: [
            { role: 'user', content: 'x'.repeat(40_000) },
            { role: 'user', content: 'x'.repeat(40_000) },
          ],
        },
      ]) {
        const res = await app.inject({
          method: 'POST',
          url: at(workspace, 'smart'),
          headers,
          payload: bad,
        });
        expect(res.statusCode, JSON.stringify(bad).slice(0, 80)).toBe(400);
      }
      expect(complete).toHaveBeenCalledTimes(3);
    } finally {
      await app.close();
    }
  });
});
