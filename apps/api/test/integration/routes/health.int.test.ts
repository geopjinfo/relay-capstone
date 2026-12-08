import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SystemHealth } from '@relay/contract';
import { createApiKeyRepository, DEFAULT_SCOPE } from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

let prod: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [prod, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
  ]);
});
afterAll(async () => {
  await Promise.all([prod.close(), graded.close()]);
});

const health = (h: ApiHarness, headers: Record<string, string> = AUTH) =>
  h.app.inject({ method: 'GET', url: '/ops/health', headers });

async function keyWith(id: string, scopes: ('settings:manage' | 'runs:read')[]): Promise<string> {
  const k = mintApiKey('test');
  await createApiKeyRepository(prod.db, DEFAULT_SCOPE).create({
    id,
    name: id,
    prefix: k.prefix,
    secretSha256: k.secretSha256,
    scopes,
    createdByUserId: null,
    expiresAt: null,
  });
  return k.key;
}

describe('GET /ops/health (REQ-375)', () => {
  it('REQ-375: production answers every check in order; no worker is a warning, not a failure', async () => {
    const res = await health(prod);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = SystemHealth.parse(JSON.parse(res.body));
    expect(body.checks.map((c) => c.name)).toEqual([
      'clock',
      'leases',
      'queue',
      'retention',
      'migrations',
      'workers',
      'backup',
    ]);
    const by = Object.fromEntries(body.checks.map((c) => [c.name, c.status]));
    // Same host, same clock; every bundled migration is applied in the test database.
    expect(by).toMatchObject({
      clock: 'ok',
      migrations: 'ok',
      workers: 'warn',
      retention: 'off',
      // REQ-433: a fresh database has no recorded backup.
      backup: 'off',
    });
    expect(body.status).toBe('warn');
  });

  it('REQ-433: the answer names this api process: profile, start and uptime, no version or KEK set', async () => {
    const res = await health(prod);
    const body = SystemHealth.parse(JSON.parse(res.body));
    expect(body.instance).toMatchObject({
      version: null,
      profile: 'production',
      secrets_kek: 'off',
      previous_keks: 0,
    });
    const instance = body.instance;
    if (instance === undefined) throw new Error('expected an instance block');
    expect(Date.parse(instance.started_at)).toBeLessThanOrEqual(Date.parse(body.checked_at));
    expect(instance.uptime_seconds).toBeGreaterThanOrEqual(0);
  });

  it('REQ-375: due work with no live worker fails the queue check and the top status', async () => {
    await prod.seed();
    const wf = await sql<{ id: string }>`SELECT id FROM workflows ORDER BY id LIMIT 1`.execute(
      prod.db,
    );
    const id = wf.rows[0]?.id;
    if (id === undefined) throw new Error('the seeds wrote no workflow');
    await sql`INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input, trace_id)
              SELECT 'run_health_due', w.id, w.definition, 'queued', 'manual', '{}', 'trace'
                FROM workflows w WHERE w.id = ${id}`.execute(prod.db);
    await sql`INSERT INTO jobs (run_id, state, run_at) VALUES ('run_health_due', 'ready', now() - interval '1 second')`.execute(
      prod.db,
    );
    try {
      const body = SystemHealth.parse(JSON.parse((await health(prod)).body));
      expect(body.status).toBe('fail');
      expect(body.checks.find((c) => c.name === 'queue')).toMatchObject({
        status: 'fail',
        details: { due: 1, live_workers: 0 },
      });
    } finally {
      await sql`DELETE FROM runs WHERE id = 'run_health_due'`.execute(prod.db);
    }
  });

  it('REQ-375: a key needs settings:manage; no credential is 401', async () => {
    const ops = await keyWith('key_health_ops', ['settings:manage']);
    const reader = await keyWith('key_health_reader', ['runs:read']);
    expect((await health(prod, { authorization: `Bearer ${ops}` })).statusCode).toBe(200);
    expect((await health(prod, { authorization: `Bearer ${reader}` })).statusCode).toBe(403);
    expect((await health(prod, {})).statusCode).toBe(401);
  });

  it('REQ-375: graded serves no /ops/health', async () => {
    expect((await health(graded)).statusCode).toBe(404);
  });
});
