import { readFileSync } from 'node:fs';
import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { SimulationEvent } from '@relay/contract';
import { loadCatalog, validateDefinition, type NodeType } from '@relay/engine';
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
const invalidDefinition = {
  ...definition,
  nodes: [{ id: 'n', type: 'notify', params: { extra: true }, next: 'ghost' }],
};

describe('sandbox service (REQ-333)', () => {
  it('REQ-333: the API answers while a backtracking schema runs and ends the simulation at five seconds', async () => {
    const token = 't'.repeat(43);
    const service = createSandboxService({ catalog });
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

  it('REQ-333: returns 429 without validating an over-limit request, then frees the slot', async () => {
    const node = vi.fn((type: NodeType) => catalog.node(type));
    const service = createSandboxService({
      catalog: { ...catalog, node },
      concurrency: 1,
    });
    const first = service.simulate({ definition }, log);
    // The API thread only reads the catalog to send its snapshot to the admitted worker.
    expect(node.mock.calls).toEqual(catalog.nodeTypes.map((type) => [type]));
    node.mockClear();
    const second = await createSandboxController(service).simulate(
      { definition: invalidDefinition },
      log,
    );
    expect(second).toMatchObject({
      status: 429,
      headers: { 'retry-after': '1' },
      body: { error: { code: 'rate_limited' } },
    });
    expect(node).not.toHaveBeenCalled();
    expect((await first).ok).toBe(true);
    expect((await service.simulate({ definition }, log)).ok).toBe(true);
  });

  it("REQ-333: an admitted invalid definition gets publish's 422 with every detail", async () => {
    const checked = validateDefinition(invalidDefinition, catalog);
    if (checked.ok) throw new Error('the definition should fail publish validation');
    const [first] = checked.errors;
    const service = createSandboxService({ catalog });
    const response = await createSandboxController(service).simulate(
      { definition: invalidDefinition },
      log,
    );
    expect(response).toMatchObject({
      status: 422,
      body: { error: { code: first.code, message: first.message, details: checked.errors } },
    });
  });

  it('REQ-333: a stop_after that names no node is 400 rather than silently running to the end', async () => {
    const service = createSandboxService({ catalog });
    expect(await service.simulate({ definition, stop_after: 'ghost' }, log)).toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
  });

  it('REQ-333: worker validation honors the publish feature flags', async () => {
    const service = createSandboxService({
      catalog,
      validation: { workflowUsage: true },
    });
    const response = await createSandboxController(service).simulate(
      { definition: { ...definition, usage: { when_to_use: 'Send a chat notification' } } },
      log,
    );
    expect(response.status).toBe(200);
  });
});
