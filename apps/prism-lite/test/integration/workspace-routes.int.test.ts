import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createRouteRepository,
  MAX_ROUTES_PER_WORKSPACE,
  MAX_VERSIONS_PER_ROUTE,
} from '../../src/repositories/route-repository.js';
import { createPrismDb } from '../support/prism-db.js';

const step = (model = 'smart') => ({
  connectionId: randomUUID(),
  model,
  timeoutMs: 10_000,
  fallback: true,
});

describe('workspace routes in Postgres (REQ-415)', () => {
  it('REQ-415: versions are numbered per route and workspace, read back newest first, and a stale edit is a conflict', async () => {
    const db = await createPrismDb();
    try {
      const repo = createRouteRepository(db.pool);
      const one = [step()];
      expect(await repo.add('ws_a', 'smart', one, 0)).toMatchObject({
        kind: 'ok',
        route: { alias: 'smart', version: 1, steps: one, retired: false },
        previous: null,
      });
      expect(await repo.add('ws_b', 'smart', [step()], undefined)).toMatchObject({
        route: { version: 1 },
      });
      const two = [step('fast'), step()];
      expect(await repo.add('ws_a', 'smart', two, 1)).toMatchObject({
        route: { version: 2, steps: two },
        previous: { version: 1 },
      });
      expect(await repo.add('ws_a', 'smart', [step()], 1)).toEqual({ kind: 'conflict', latest: 2 });
      expect((await repo.history('ws_a', 'smart'))?.map((v) => v.version)).toEqual([2, 1]);
      expect((await repo.find('ws_a', 'smart', 1))?.steps).toEqual(one);
      expect((await repo.find('ws_a', 'smart'))?.version).toBe(2);
      expect(await repo.find('ws_a', 'smart', 3)).toBeUndefined();
      expect(await repo.history('ws_c', 'smart')).toBeUndefined();
      expect((await repo.find('ws_a', 'smart'))?.createdAt).toMatch(/Z$/);
    } finally {
      await db.drop();
    }
  });

  it('REQ-415: concurrent saves get distinct versions, and only one of several edits from the same version wins', async () => {
    const db = await createPrismDb();
    try {
      const repo = createRouteRepository(db.wide);
      const blind = await Promise.all(
        Array.from({ length: 20 }, () => repo.add('ws_a', 'busy', [step()], undefined)),
      );
      expect(blind.every((o) => o.kind === 'ok')).toBe(true);
      expect((await repo.history('ws_a', 'busy'))?.map((v) => v.version)).toEqual(
        Array.from({ length: 20 }, (_, i) => 20 - i),
      );
      const racing = await Promise.all(
        Array.from({ length: 10 }, () => repo.add('ws_a', 'busy', [step()], 20)),
      );
      expect(racing.filter((o) => o.kind === 'ok')).toHaveLength(1);
      expect(racing.filter((o) => o.kind === 'conflict')).toHaveLength(9);
    } finally {
      await db.drop();
    }
  });

  it('REQ-415: retiring adds an empty version, a retired or missing route cannot be retired, and a workspace holds at most 100 routes', async () => {
    const db = await createPrismDb();
    try {
      const repo = createRouteRepository(db.pool);
      expect(await repo.add('ws_a', 'gone', [], undefined)).toEqual({ kind: 'not_found' });
      await repo.add('ws_a', 'gone', [step()], undefined);
      expect(await repo.add('ws_a', 'gone', [], 1)).toMatchObject({
        route: { version: 2, retired: true, steps: [] },
      });
      expect(await repo.add('ws_a', 'gone', [], undefined)).toEqual({ kind: 'not_found' });
      expect((await repo.list('ws_a')).map((r) => [r.alias, r.retired])).toEqual([['gone', true]]);

      for (let i = 1; i < MAX_ROUTES_PER_WORKSPACE; i += 1) {
        await repo.add('ws_a', `r${String(i)}`, [step()], undefined);
      }
      expect(await repo.add('ws_a', 'one-more', [step()], undefined)).toEqual({
        kind: 'route_limit',
      });
      // An existing route still takes new versions at the limit.
      expect(await repo.add('ws_a', 'r1', [step('fast')], 1)).toMatchObject({ kind: 'ok' });
      expect(await repo.list('ws_a')).toHaveLength(MAX_ROUTES_PER_WORKSPACE);
      // A retired name still holds its place.
      await repo.add('ws_a', 'r2', [], 1);
      expect(await repo.add('ws_a', 'one-more', [step()], undefined)).toEqual({
        kind: 'route_limit',
      });

      await db.pool.query(
        `INSERT INTO prism.workspace_routes (workspace_id, alias, version, chain, retired)
         VALUES ('ws_b', 'long', $1, $2::jsonb, false)`,
        [MAX_VERSIONS_PER_ROUTE, JSON.stringify([step()])],
      );
      expect(await repo.add('ws_b', 'long', [step('fast')], undefined)).toEqual({
        kind: 'version_limit',
      });
    } finally {
      await db.drop();
    }
  }, 60_000);

  it('REQ-415: the table refuses a retired route with steps, a live one without, and the gateway role may only read and add', async () => {
    const db = await createPrismDb();
    try {
      const insert = (chain: string, retired: boolean) =>
        db.pool.query(
          `INSERT INTO prism.workspace_routes (workspace_id, alias, version, chain, retired)
           VALUES ('ws_a', 'x', 1, $1::jsonb, $2)`,
          [chain, retired],
        );
      await expect(insert('[]', false)).rejects.toThrow(/check/);
      await expect(insert(JSON.stringify([step()]), true)).rejects.toThrow(/check/);
      await expect(insert('{}', false)).rejects.toThrow(/check/);
      const grants = await db.pool.query<{ privilege_type: string }>(
        `SELECT privilege_type FROM information_schema.role_table_grants
          WHERE grantee = 'prism_gateway' AND table_schema = 'prism'
            AND table_name = 'workspace_routes' ORDER BY privilege_type`,
      );
      const roles = await db.pool.query(`SELECT 1 FROM pg_roles WHERE rolname = 'prism_gateway'`);
      expect(grants.rows.map((r) => r.privilege_type)).toEqual(
        roles.rows.length === 0 ? [] : ['INSERT', 'SELECT'],
      );
    } finally {
      await db.drop();
    }
  });

  it('REQ-420: a version keeps its data requirements, an empty one and a retirement store none, and a bad stored value is never served', async () => {
    const db = await createPrismDb();
    try {
      const repo = createRouteRepository(db.pool);
      const saved = await repo.add('ws_dc', 'private', [step()], 0, {
        region: 'eu',
        zeroRetention: true,
      });
      expect(saved).toMatchObject({
        route: { version: 1, requires: { region: 'eu', zeroRetention: true } },
      });
      expect((await repo.find('ws_dc', 'private'))?.requires).toEqual({
        region: 'eu',
        zeroRetention: true,
      });
      const open = await repo.add('ws_dc', 'private', [step()], 1, {});
      expect(open.kind === 'ok' ? open.route : undefined).not.toHaveProperty('requires');
      const retired = await repo.add('ws_dc', 'private', [], 2, { region: 'eu' });
      expect(retired.kind === 'ok' ? retired.route : undefined).not.toHaveProperty('requires');
      const stored = await db.pool.query<{ version: number; requires: unknown }>(
        `SELECT version, requires FROM prism.workspace_routes
          WHERE workspace_id = 'ws_dc' ORDER BY version`,
      );
      expect(stored.rows).toEqual([
        { version: 1, requires: { region: 'eu', zeroRetention: true } },
        { version: 2, requires: null },
        { version: 3, requires: null },
      ]);
      // Written around the gateway: a read refuses it rather than serving an unchecked route.
      await db.pool.query(
        `UPDATE prism.workspace_routes SET requires = '{"region":"mars"}'
          WHERE workspace_id = 'ws_dc' AND version = 1`,
      );
      await expect(repo.find('ws_dc', 'private', 1)).rejects.toThrow();
    } finally {
      await db.drop();
    }
  });

  it('REQ-422: a version keeps its cache choice, a retirement keeps none, and older rows read as off', async () => {
    const db = await createPrismDb();
    try {
      const repo = createRouteRepository(db.pool);
      const cached = await repo.add('ws_c', 'smart', [step()], 0, undefined, true);
      expect(cached).toMatchObject({ route: { version: 1, cache: true } });
      expect((await repo.find('ws_c', 'smart', 1))?.cache).toBe(true);
      const plain = await repo.add('ws_c', 'smart', [step()], 1);
      expect(plain.kind === 'ok' ? plain.route : undefined).not.toHaveProperty('cache');
      const retired = await repo.add('ws_c', 'smart', [], 2, undefined, true);
      expect(retired.kind === 'ok' ? retired.route : undefined).not.toHaveProperty('cache');
      const stored = await db.pool.query<{ version: number; cache: boolean }>(
        `SELECT version, cache FROM prism.workspace_routes
          WHERE workspace_id = 'ws_c' ORDER BY version`,
      );
      expect(stored.rows).toEqual([
        { version: 1, cache: true },
        { version: 2, cache: false },
        { version: 3, cache: false },
      ]);
      const column = await db.pool.query<{ column_default: string; is_nullable: string }>(
        `SELECT column_default, is_nullable FROM information_schema.columns
          WHERE table_schema = 'prism' AND table_name = 'workspace_routes' AND column_name = 'cache'`,
      );
      expect(column.rows).toEqual([{ column_default: 'false', is_nullable: 'NO' }]);
    } finally {
      await db.drop();
    }
  });
});
