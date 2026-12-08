import type { AuditRepository, NewAuditEvent, StoredSetting, UnitOfWork } from '@relay/db';
import { describe, expect, it } from 'vitest';
import type { AuditSource } from '../../../src/lib/audit-source.js';
import type { RouteList } from '../../../src/lib/gateway-admin-client.js';
import {
  createAiDefaultRouteService,
  DEFAULT_ROUTE_KEY,
  type DefaultRouteRepositories,
} from '../../../src/services/ai-default-route-service.js';
import { fail, ok, type Result } from '../../../src/services/result.js';

const SOURCE: AuditSource = {
  actorType: 'user',
  actorId: 'usr_admin',
  channel: 'console',
  requestId: 'req-1',
  traceId: null,
};
const WS = 'ws_default';
const AT = '2026-12-08T00:00:00.000Z';

function route(alias: string, retired = false): RouteList[number] {
  return { alias, version: 1, steps: [], retired, createdAt: AT };
}

function setup(routes: Result<RouteList> = ok([route('smart'), route('old', true)])) {
  let stored: StoredSetting | undefined;
  const settings: DefaultRouteRepositories['settings'] = {
    get: (key) => Promise.resolve(key === DEFAULT_ROUTE_KEY ? stored : undefined),
    put(key, version, value, actor) {
      if ((stored?.version ?? 0) !== version) return Promise.resolve(undefined);
      const before = stored;
      stored = {
        key,
        value: value ?? null,
        version: version + 1,
        changed_by: actor,
        changed_at: new Date(AT),
      };
      return Promise.resolve({ before, after: stored });
    },
  };
  const rows: NewAuditEvent[] = [];
  const audit: AuditRepository = {
    append(e) {
      rows.push(e);
      return Promise.resolve();
    },
  };
  const uow: UnitOfWork<DefaultRouteRepositories> = {
    transaction: (fn) => fn({ settings, audit }),
  };
  let listed = 0;
  const service = createAiDefaultRouteService({
    uow: () => uow,
    routes: {
      list: () => {
        listed += 1;
        return Promise.resolve(routes);
      },
    },
  });
  return { service, rows, stored: () => stored, listed: () => listed };
}

describe('workspace default route (REQ-416 part four)', () => {
  it('REQ-416: with none set the default route is null at version 0', async () => {
    const { service } = setup();
    expect(await service.get(WS)).toEqual({ ok: true, value: { route: null, version: 0 } });
  });

  it('REQ-416: an admin sets a live route, it is stored with the actor and audited, and clearing it audits too', async () => {
    const { service, rows, stored } = setup();
    expect(await service.put(WS, { route: 'smart', version: 0 }, SOURCE)).toEqual({
      ok: true,
      value: { route: 'smart', version: 1 },
    });
    expect(stored()).toMatchObject({ value: { route: 'smart' }, changed_by: 'usr_admin' });
    expect(await service.get(WS)).toEqual({ ok: true, value: { route: 'smart', version: 1 } });
    expect(await service.put(WS, { route: null, version: 1 }, SOURCE)).toEqual({
      ok: true,
      value: { route: null, version: 2 },
    });
    expect(rows).toMatchObject([
      {
        action: 'ai_default_route_changed',
        targetId: WS,
        summary: { before: null, after: 'smart' },
      },
      { action: 'ai_default_route_changed', summary: { before: 'smart', after: null } },
    ]);
  });

  it('REQ-416: a route the gateway does not list, or a retired one, is a 400 on body.route and nothing is stored', async () => {
    const { service, stored, rows } = setup();
    for (const name of ['ghost', 'old']) {
      const res = await service.put(WS, { route: name, version: 0 }, SOURCE);
      expect(res).toMatchObject({
        ok: false,
        error: { code: 'invalid_request', details: [{ path: 'body.route' }] },
      });
    }
    expect(stored()).toBeUndefined();
    expect(rows).toEqual([]);
  });

  it('REQ-416: a stale version is a 409 revision_conflict and keeps the stored route', async () => {
    const { service, stored } = setup();
    await service.put(WS, { route: 'smart', version: 0 }, SOURCE);
    const res = await service.put(WS, { route: null, version: 0 }, SOURCE);
    expect(res).toMatchObject({ ok: false, error: { code: 'revision_conflict' } });
    expect(stored()?.value).toEqual({ route: 'smart' });
  });

  it('REQ-416: clearing asks the gateway nothing, and a gateway failure on a set is passed on', async () => {
    const down = setup(fail('internal_error', 'Internal error'));
    expect(await down.service.put(WS, { route: null, version: 0 }, SOURCE)).toMatchObject({
      ok: true,
    });
    expect(down.listed()).toBe(0);
    expect(await down.service.put(WS, { route: 'smart', version: 1 }, SOURCE)).toMatchObject({
      ok: false,
      error: { code: 'internal_error' },
    });
  });

  it('REQ-416: an unreadable stored value reads as no default, so the builder still opens', async () => {
    const broken = setup();
    await broken.service.put(WS, { route: 'smart', version: 0 }, SOURCE);
    const row = broken.stored();
    if (row === undefined) throw new Error('nothing stored');
    row.value = { route: 42 };
    expect(await broken.service.get(WS)).toEqual({ ok: true, value: { route: null, version: 1 } });
  });

  it('REQ-416: clearing an unreadable stored value rewrites it, so an admin can repair it', async () => {
    const broken = setup();
    await broken.service.put(WS, { route: 'smart', version: 0 }, SOURCE);
    const row = broken.stored();
    if (row === undefined) throw new Error('nothing stored');
    row.value = { route: 42 };
    expect(await broken.service.put(WS, { route: null, version: 1 }, SOURCE)).toEqual({
      ok: true,
      value: { route: null, version: 2 },
    });
    expect(broken.stored()?.value).toEqual({ route: null });
  });

  it('REQ-416: a change with no signed-in user is refused loudly rather than recorded as system', async () => {
    const { service, stored } = setup();
    await expect(
      service.put(WS, { route: 'smart', version: 0 }, { ...SOURCE, actorId: null }),
    ).rejects.toThrow(/signed-in user/);
    expect(stored()).toBeUndefined();
  });
});
