import { readFileSync } from 'node:fs';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { SimulationEvent } from '@relay/contract';
import { loadCatalog, validateDefinition } from '@relay/engine';
import { buildApi } from '../../../src/app.js';
import { loadApiConfig } from '../../../src/config.js';
import { createSandboxController } from '../../../src/controllers/sandbox-controller.js';
import { sandboxRoutes } from '../../../src/routes/sandbox-routes.js';
import { createSandboxService } from '../../../src/services/sandbox-service.js';

const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const log = pino({ level: 'silent' });
const definition = {
  id: 'wf_sim',
  name: 'sim',
  trigger: { type: 'manual' as const },
  entry: 'n',
  limits: { max_steps: 3, timeout_seconds: 60, max_ai_tokens: 0 },
  nodes: [
    { id: 'n', type: 'notify', params: { channel: 'chat', to: '#x', message: 'hi' }, next: null },
  ],
};

describe('sandbox service (REQ-333)', () => {
  it('REQ-333: the API answers while a backtracking schema runs and ends the simulation at five seconds', async () => {
    const token = 't'.repeat(43);
    const service = createSandboxService({
      catalog,
      workflows: {
        validate(input) {
          const result = validateDefinition(input, catalog);
          return { errors: result.ok ? [] : result.errors, warnings: [], lint: [] };
        },
      },
    });
    const api = buildApi(
      loadApiConfig({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
        RELAY_DEMO_TOKEN: token,
      }),
      {
        logger: log,
        platformRoutes: [sandboxRoutes(createSandboxController(service))],
        publicRoutes: [
          (app) => {
            app.get('/health', () => ({ ok: true }));
          },
        ],
      },
    );
    try {
      await api.ready();
      const started = performance.now();
      const pending = api
        .inject({
          method: 'POST',
          url: '/sandbox/simulate',
          headers: { authorization: `Bearer ${token}` },
          payload: {
            definition: {
              ...definition,
              limits: { ...definition.limits, max_ai_tokens: 1_024 },
              nodes: [
                {
                  id: 'n',
                  type: 'notify',
                  params: { channel: 'chat', to: '#x', message: 'hi' },
                  next: 'ai',
                },
                {
                  id: 'ai',
                  type: 'ai',
                  next: null,
                  params: {
                    prompt: 'p',
                    output_schema: {
                      type: 'object',
                      properties: { text: { type: 'string', pattern: '^(a+)+$' } },
                      required: ['text'],
                    },
                  },
                },
              ],
            },
            ai: { ai: { answer: { text: 'a'.repeat(29) + '!' } } },
          },
        })
        .then((response) => ({ response, elapsed: performance.now() - started }));

      await new Promise<void>((resolve) => setTimeout(resolve, 1_000));
      const health = await api.inject({ method: 'GET', url: '/health' });
      expect(health.statusCode).toBe(200);
      const healthElapsed = performance.now() - started;
      const { response, elapsed } = await pending;
      expect(healthElapsed).toBeLessThan(3_500);
      expect(elapsed).toBeGreaterThanOrEqual(4_900);
      expect(elapsed).toBeLessThan(7_000);
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('application/x-ndjson');
      expect(response.body.endsWith('\n')).toBe(true);
      expect(
        response.body
          .trimEnd()
          .split('\n')
          .map((line) => SimulationEvent.parse(JSON.parse(line))),
      ).toEqual([
        expect.objectContaining({ type: 'step', node_id: 'n', status: 'succeeded' }),
        expect.objectContaining({
          type: 'end',
          status: 'budget_exceeded',
          error: {
            code: 'budget_exceeded',
            message: 'The simulation stopped at its limit of 500 events, 5000 ms or 262144 bytes',
          },
        }),
      ]);
    } finally {
      await api.close();
    }
  }, 35_000);

  it('REQ-333: refuses past its concurrency limit with rate_limited and Retry-After, then frees the slot', async () => {
    const service = createSandboxService({
      catalog,
      workflows: { validate: () => ({ errors: [], warnings: [], lint: [] }) },
      concurrency: 1,
    });
    const first = service.simulate({ definition }, log);
    // Let the first reach its own turn of the event loop, as a separate request would.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const second = await service.simulate({ definition }, log);
    expect(second).toMatchObject({
      ok: false,
      error: { code: 'rate_limited', retryAfterSeconds: 1 },
    });
    expect((await first).ok).toBe(true);
    expect((await service.simulate({ definition }, log)).ok).toBe(true);
  });

  it("REQ-333: a definition publish would refuse gets publish's first error and every detail", async () => {
    const errors = [
      { code: 'dangling_reference' as const, path: 'nodes.0.next', message: 'no node ghost' },
      { code: 'unknown_param' as const, path: 'nodes.0.params.x', message: 'x' },
    ];
    const service = createSandboxService({
      catalog,
      workflows: { validate: () => ({ errors, warnings: [], lint: [] }) },
    });
    expect(await service.simulate({ definition }, log)).toEqual({
      ok: false,
      error: { code: 'dangling_reference', message: 'no node ghost', details: errors },
    });
  });

  it('REQ-333: a stop_after that names no node is 400 rather than silently running to the end', async () => {
    const service = createSandboxService({
      catalog,
      workflows: { validate: () => ({ errors: [], warnings: [], lint: [] }) },
    });
    expect(await service.simulate({ definition, stop_after: 'ghost' }, log)).toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
  });
});
