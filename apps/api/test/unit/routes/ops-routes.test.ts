import { pino } from 'pino';
import { FlagsResponse, GradedFlagsResponse, ProductionFlagsResponse } from '@relay/contract';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApi, type RelayFastify } from '../../../src/app.js';
import { loadApiConfig } from '../../../src/config.js';
import { DatabaseFailureError } from '@relay/engine';
import {
  createHealthController,
  createOpsController,
} from '../../../src/controllers/ops-controller.js';
import { opsFlagsRoutes, opsHealthRoutes, opsRoutes } from '../../../src/routes/ops-routes.js';
import { createHealthService } from '../../../src/services/health-service.js';
import {
  createReadinessService,
  type DrainState,
} from '../../../src/services/readiness-service.js';

const config = loadApiConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
  RELAY_DEMO_TOKEN: 't'.repeat(43),
});

let app: RelayFastify | undefined;
afterEach(async () => {
  await app?.close();
});

function build(state: DrainState, up: boolean): RelayFastify {
  const readiness = createReadinessService({
    state,
    ping: () =>
      Promise.resolve(up ? { ok: true } : { ok: false, reason: 'error', cause: new Error('down') }),
    timeoutMs: 1_000,
  });
  const ops = createOpsController(
    readiness,
    { profile: config.profile, flags: [...config.flags] },
    1000,
  );
  app = buildApi(config, {
    logger: pino({ level: 'silent' }),
    platformRoutes: [opsFlagsRoutes(ops)],
    publicRoutes: [opsRoutes(ops)],
  });
  return app;
}

describe('ops routes', () => {
  it('REQ-046: /health is 200 without auth and says only ok, even when the database is down', async () => {
    const res = await build({ draining: false }, false).inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ status: 'ok' });
  });

  it('REQ-069: /ready is 200 without auth when the database answers', async () => {
    const res = await build({ draining: false }, true).inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ status: 'ready' });
  });

  it('REQ-069: /ready is 503 database_unavailable when it does not', async () => {
    const res = await build({ draining: false }, false).inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toEqual({
      error: { code: 'database_unavailable', message: 'The database is unavailable' },
    });
  });

  it('REQ-073: while draining /ready is 503 draining and /health stays 200', async () => {
    const api = build({ draining: true }, true);
    const ready = await api.inject({ method: 'GET', url: '/ready' });
    expect(ready.statusCode).toBe(503);
    expect(JSON.parse(ready.body)).toMatchObject({ error: { code: 'draining' } });
    expect((await api.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
  });

  it('REQ-201: /ops/flags needs the Bearer token and lists the profile and every flag with its source', async () => {
    const api = build({ draining: false }, true);
    const anon = await api.inject({ method: 'GET', url: '/ops/flags' });
    expect(anon.statusCode).toBe(401);
    const res = await api.inject({
      method: 'GET',
      url: '/ops/flags',
      headers: { authorization: `Bearer ${'t'.repeat(43)}` },
    });
    expect(res.statusCode).toBe(200);
    const body = FlagsResponse.parse(JSON.parse(res.body));
    expect(body.profile).toBe('graded');
    expect(body.flags.map((f) => f.name)).toEqual([
      'NL_COMPILER_ENABLED',
      'OTEL_ENABLED',
      'RELAY_EXT_CATALOG',
      'RELAY_AI_GATEWAY',
      'RELAY_API_KEYS',
      'RELAY_DEMO_TOKEN_DISABLED',
      'RELAY_LOCAL_LOGIN',
      'RELAY_OIDC_LOGIN',
      'RELAY_SAML_LOGIN',
      'RELAY_LIVE_EDIT',
      'RELAY_SECRETS',
      'RELAY_SCHEDULES',
      'RELAY_TRIGGER_IDEMPOTENCY',
      'RELAY_NO_SELF_APPROVAL',
      'RELAY_SECURITY_HEADERS',
      'RELAY_DOCS_AUTH',
      'RELAY_WORKFLOW_USAGE',
      'RELAY_RATE_LIMITS',
      'RELAY_ENFORCE_LIMITS',
      'RELAY_EVENT_STREAM',
      'RELAY_QUEUE_ADMISSION',
      'RELAY_PRIORITY',
      'RELAY_RETENTION',
      'RELAY_WEBHOOKS',
      'RELAY_RECOVERY',
      'RELAY_FAILURE_ROUTING',
      'RELAY_AI_INPUT_GUARD',
    ]);
  });

  it('REQ-373: production /ops/flags gives the step ceiling the api is configured with', async () => {
    const readiness = createReadinessService({
      state: { draining: false },
      ping: () => Promise.resolve({ ok: true }),
      timeoutMs: 1_000,
    });
    const production = loadApiConfig({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
      RELAY_PROFILE: 'production',
      RELAY_API_KEYS: 'false',
      RELAY_DEMO_TOKEN_DISABLED: 'false',
      RELAY_DEMO_TOKEN: 't'.repeat(43),
      ENGINE_MAX_STEPS_CEILING: '300',
    });
    const ops = createOpsController(
      readiness,
      { profile: production.profile, flags: [...production.flags] },
      production.stepCeiling,
    );
    app = buildApi(production, {
      logger: pino({ level: 'silent' }),
      platformRoutes: [opsFlagsRoutes(ops)],
      publicRoutes: [],
    });
    const res = await app.inject({
      method: 'GET',
      url: '/ops/flags',
      headers: { authorization: `Bearer ${'t'.repeat(43)}` },
    });
    expect(res.statusCode).toBe(200);
    expect(ProductionFlagsResponse.parse(res.json()).step_ceiling).toBe(300);
    const doc = JSON.stringify(app.swagger().paths?.['/ops/flags']);
    expect(doc).toContain('"step_ceiling"');
  });

  it('REQ-085: graded /ops/flags keeps the v1 body and schema, without the step ceiling', async () => {
    const api = build({ draining: false }, true);
    const res = await api.inject({
      method: 'GET',
      url: '/ops/flags',
      headers: { authorization: `Bearer ${'t'.repeat(43)}` },
    });
    expect(res.statusCode).toBe(200);
    const body: unknown = res.json();
    expect(GradedFlagsResponse.parse(body)).toEqual(body);
    expect(body).not.toHaveProperty('step_ceiling');
    expect(JSON.stringify(api.swagger().paths?.['/ops/flags'])).not.toContain('step_ceiling');
  });

  it.each(['graded', 'production'] as const)(
    'REQ-373: the %s flags schema and body both follow the one profile the controller is given (#1345)',
    async (profile) => {
      const readiness = createReadinessService({
        state: { draining: false },
        ping: () => Promise.resolve({ ok: true }),
        timeoutMs: 1_000,
      });
      const ops = createOpsController(readiness, { profile, flags: [] }, 400);
      app = buildApi(config, {
        logger: pino({ level: 'silent' }),
        platformRoutes: [opsFlagsRoutes(ops)],
        publicRoutes: [],
      });
      const res = await app.inject({
        method: 'GET',
        url: '/ops/flags',
        headers: { authorization: `Bearer ${'t'.repeat(43)}` },
      });
      expect(res.statusCode).toBe(200);
      const body: unknown = res.json();
      const doc = JSON.stringify(app.swagger().paths?.['/ops/flags']);
      if (profile === 'production') {
        expect(ProductionFlagsResponse.parse(body)).toEqual({
          profile,
          flags: [],
          step_ceiling: 400,
        });
        expect(doc).toContain('"step_ceiling"');
      } else {
        expect(GradedFlagsResponse.parse(body)).toEqual({ profile, flags: [] });
        expect(doc).not.toContain('step_ceiling');
      }
    },
  );

  it.each(['owner', 'admin', 'editor', 'approver', 'viewer'] as const)(
    'REQ-432: /ops/flags serves boot settings without a permission header for %s',
    async (role) => {
      const readiness = createReadinessService({
        state: { draining: false },
        ping: () => Promise.resolve({ ok: true }),
        timeoutMs: 1_000,
      });
      const ops = createOpsController(readiness, { profile: 'production', flags: [] }, 1000);
      app = buildApi(
        loadApiConfig({
          NODE_ENV: 'test',
          DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
          RELAY_DEMO_TOKEN: 't'.repeat(43),
          RELAY_PROFILE: 'production',
          RELAY_LOCAL_LOGIN: 'true',
          RELAY_API_KEYS: 'false',
        }),
        {
          logger: pino({ level: 'silent' }),
          platformRoutes: [opsFlagsRoutes(ops)],
          publicRoutes: [],
          sessions: {
            find: () => Promise.resolve({ sessionId: 'ses_1', userId: 'usr_1' }),
            touch: () => undefined,
          },
          access: {
            workspaceId: 'ws_default',
            accessOf: () => Promise.resolve({ role, grants: new Map(), caps: new Map() }),
            workflowOf: () => Promise.resolve(null),
          },
        },
      );
      const res = await app.inject({
        method: 'GET',
        url: '/ops/flags',
        headers: { cookie: `__Host-relay_session=${'s'.repeat(43)}` },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-relay-workspace-admin']).toBeUndefined();
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(FlagsResponse.parse(res.json())).toEqual({
        profile: 'production',
        flags: [],
        step_ceiling: 1000,
      });
    },
  );

  it('REQ-432: /ops/flags omits the signed-in Admin hint for the demo token', async () => {
    const res = await build({ draining: false }, true).inject({
      method: 'GET',
      url: '/ops/flags',
      headers: { authorization: `Bearer ${'t'.repeat(43)}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-relay-workspace-admin']).toBeUndefined();
  });

  it('REQ-201: /health and /ready never carry the profile or a flag', async () => {
    const api = build({ draining: false }, true);
    for (const url of ['/health', '/ready']) {
      const res = await api.inject({ method: 'GET', url });
      expect(res.body).not.toMatch(/profile|graded|_ENABLED|flags/i);
    }
  });

  it('REQ-375: /ops/health is 503 database_unavailable when the database is down', async () => {
    const health = createHealthService({
      uow: { transaction: () => Promise.reject(new DatabaseFailureError('connection refused')) },
      knownMigrations: [],
      retention: null,
      freshSeconds: 60,
    });
    app = buildApi(config, {
      logger: pino({ level: 'silent' }),
      platformRoutes: [opsHealthRoutes(createHealthController(health))],
      publicRoutes: [],
    });
    const res = await app.inject({
      method: 'GET',
      url: '/ops/health',
      headers: { authorization: `Bearer ${'t'.repeat(43)}` },
    });
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body)).toMatchObject({ error: { code: 'database_unavailable' } });
  });
});
