import { Agent, request } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { ErrorBody } from '@relay/contract';
import { buildApi } from '../../src/app.js';
import { loadApiConfig } from '../../src/config.js';
import { createOpsController } from '../../src/controllers/ops-controller.js';
import { opsRoutes } from '../../src/routes/ops-routes.js';
import { createReadinessService, type DrainState } from '../../src/services/readiness-service.js';
import { createShutdown } from '../../src/shutdown.js';

interface Got {
  readonly status: number;
  readonly body: string;
}

function get(port: number, path: string, agent: Agent): Promise<Got> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, agent }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (body += c));
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('api drain against a real listener', () => {
  it('REQ-073: an in-flight request finishes, the next ones on its socket see draining and a live /health, then the pool closes', async () => {
    const state: DrainState = { draining: false };
    const readiness = createReadinessService({
      state,
      ping: () => Promise.resolve({ ok: true }),
      timeoutMs: 1_000,
    });
    const app = buildApi(
      loadApiConfig({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgres://a@b/c',
        RELAY_DEMO_TOKEN: 't'.repeat(43),
      }),
      {
        logger: pino({ level: 'silent' }),
        platformRoutes: [],
        publicRoutes: [
          opsRoutes(createOpsController(readiness, { profile: 'graded', flags: [] }, 1000)),
          (a) => {
            a.get('/slow', async () => {
              await sleep(400);
              return { done: true };
            });
          },
        ],
      },
    );
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const { port } = address;
    const agent = (): Agent => new Agent({ keepAlive: true, maxSockets: 1 });
    const slowAgent = agent();
    // Fastify closes idle keep-alive sockets at close(), so only a busy one carries a request
    // into the drain.
    expect((await get(port, '/ready', slowAgent)).status).toBe(200);

    const events: string[] = [];
    const shutdown = createShutdown({
      state,
      drainMs: 5_000,
      logger: pino({ level: 'silent' }),
      closeServer: () => app.close(),
      cancelOutbound: () => undefined,
      closeResources: [
        () => {
          events.push('pool closed');
          return Promise.resolve();
        },
      ],
      exit: (code) => events.push(`exit ${String(code)}`),
    });

    // A second busy socket carries /health into the drain: Fastify closes each socket after its
    // first answer during close(), so one socket carries only one queued request.
    const healthAgent = agent();
    expect((await get(port, '/health', healthAgent)).status).toBe(200);
    const slow = get(port, '/slow', slowAgent);
    const slow2 = get(port, '/slow', healthAgent);
    await sleep(50);
    const stopping = shutdown('SIGTERM');
    const ready = get(port, '/ready', slowAgent).then(
      (r) => r,
      (e: unknown) => ({ status: -1, body: String(e) }),
    );
    const health = get(port, '/health', healthAgent).then(
      (r) => r,
      (e: unknown) => ({ status: -1, body: String(e) }),
    );
    expect(events).toEqual([]);
    expect(await slow).toEqual({ status: 200, body: '{"done":true}' });
    expect(await slow2).toEqual({ status: 200, body: '{"done":true}' });
    // Queued behind the in-flight request on its socket, so it reaches a handler mid-drain.
    const got = await ready;
    expect(got.status).toBe(503);
    expect(ErrorBody.parse(JSON.parse(got.body)).error.code).toBe('draining');
    // Liveness stays up for the whole drain (REQ-073).
    expect(await health).toEqual({ status: 200, body: '{"status":"ok"}' });
    await stopping;
    expect(events).toEqual(['pool closed', 'exit 0']);
    slowAgent.destroy();
    healthAgent.destroy();
  });
});
