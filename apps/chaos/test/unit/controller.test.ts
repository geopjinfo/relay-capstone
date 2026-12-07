import { createServer, type Server } from 'node:http';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { createController, type GateClient } from '../../src/controller.js';

const TOKEN = 'c'.repeat(40);
const RUN = 'run_0b9f0a52-7a3e-4d8e-9a43-3f1c2b7d5e10';

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

async function controller(owner: string | null, answer: Awaited<ReturnType<GateClient['kill']>>) {
  const killed: string[] = [];
  const asked: string[] = [];
  const handle = createController({
    token: TOKEN,
    leaseOwnerOf: (runId) => {
      asked.push(runId);
      return Promise.resolve(owner);
    },
    gate: {
      kill: (target) => {
        killed.push(target);
        return Promise.resolve(answer);
      },
    },
    log: pino({ level: 'silent' }),
  });
  const server = createServer((req, res) => void handle(req, res));
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const base = `http://127.0.0.1:${String(port)}`;
  const call = (path: string, token = TOKEN, method = 'POST') =>
    fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token}` } });
  return { call, killed, asked };
}

describe('REQ-491: chaos controller', () => {
  it('REQ-491: asks the gate to kill the host that holds the run lease', async () => {
    const c = await controller('abc123def456:7:9f3a1c', { status: 200, retryAfter: null });
    const res = await c.call(`/runs/${RUN}/kill-worker`);
    expect(res.status).toBe(202);
    expect(c.asked).toEqual([RUN]);
    expect(c.killed).toEqual(['abc123def456']);
  });

  it('REQ-491: a run with no lease kills nothing', async () => {
    const c = await controller(null, { status: 200, retryAfter: null });
    expect((await c.call(`/runs/${RUN}/kill-worker`)).status).toBe(409);
    expect(c.killed).toEqual([]);
  });

  it('REQ-491: passes the gate refusal through, with Retry-After', async () => {
    const c = await controller('abc123def456:7:9f3a1c', { status: 429, retryAfter: '12' });
    const res = await c.call(`/runs/${RUN}/kill-worker`);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('12');
    const outside = await controller('laptop:7:9f3a1c', { status: 400, retryAfter: null });
    expect((await outside.call(`/runs/${RUN}/kill-worker`)).status).toBe(409);
  });

  it('REQ-491: needs the chaos token and a well-formed run id', async () => {
    const c = await controller('abc123def456:7:9f3a1c', { status: 200, retryAfter: null });
    expect((await c.call(`/runs/${RUN}/kill-worker`, 'x'.repeat(40))).status).toBe(401);
    expect((await c.call(`/runs/run_1';--/kill-worker`)).status).toBe(404);
    expect((await c.call(`/runs/${RUN}/kill-worker`, TOKEN, 'GET')).status).toBe(404);
    expect(c.asked).toEqual([]);
  });
});
