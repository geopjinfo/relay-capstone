import { createServer, type Server } from 'node:http';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { loadControllerConfig, loadGateConfig } from '../../src/config.js';
import {
  createController,
  gateOverHttp,
  leaseHoldersQuery,
  leaseOwnerQuery,
  type GateClient,
} from '../../src/controller.js';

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
    const outside = await controller('laptop:7:9f3a1c', {
      status: 400,
      retryAfter: null,
      error: 'bad_target',
    });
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

describe('REQ-491: chaos controller wiring', () => {
  it('REQ-491: reads the lease owner only while the job is leased', async () => {
    const seen: { text: string; values: readonly unknown[] }[] = [];
    const db = {
      query: (text: string, values: readonly unknown[]) => {
        seen.push({ text, values });
        return Promise.resolve({ rows: [{ lease_owner: 'abc123def456:7:9f3a1c' }] });
      },
    };
    expect(await leaseOwnerQuery(db)(RUN)).toBe('abc123def456:7:9f3a1c');
    expect(seen).toEqual([
      {
        text: "SELECT lease_owner FROM jobs WHERE run_id = $1 AND state = 'leased'",
        values: [RUN],
      },
    ]);
    const none = { query: () => Promise.resolve({ rows: [] }) };
    expect(await leaseOwnerQuery(none)(RUN)).toBeNull();
  });

  it('REQ-490: lists workers holding leases from the jobs table', async () => {
    const seen: { text: string; values: readonly unknown[] }[] = [];
    const db = {
      query: (text: string, values: readonly unknown[]) => {
        seen.push({ text, values });
        return Promise.resolve({ rows: [{ id: 'abc123def456', runs: 2 }, { runs: 'bad' }] });
      },
    };
    expect(await leaseHoldersQuery(db)()).toEqual([{ id: 'abc123def456', runs: 2 }]);
    expect(seen).toEqual([
      {
        text: "SELECT split_part(lease_owner, ':', 1) AS id, count(*)::int AS runs FROM jobs WHERE state = 'leased' GROUP BY 1 ORDER BY 1",
        values: [],
      },
    ]);
  });

  it('REQ-491: calls the gate at POST /kill/{target} with the gate token', async () => {
    const seen: string[] = [];
    const server = createServer((req, res) => {
      seen.push(`${req.method ?? ''} ${req.url ?? ''} ${req.headers.authorization ?? ''}`);
      res.writeHead(429, { 'retry-after': '7' });
      res.end('{}');
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const gate = gateOverHttp(`http://127.0.0.1:${String(port)}`, 'g'.repeat(40));
    expect(await gate.kill('abc123def456')).toEqual({ status: 429, retryAfter: '7', error: null });
    expect(seen).toEqual([`POST /kill/abc123def456 Bearer ${'g'.repeat(40)}`]);
  });

  it('REQ-491: refuses one token for both the controller and the gate', () => {
    const env = { DATABASE_URL: 'postgres://relay:relay@postgres:5432/relay' };
    expect(() =>
      loadControllerConfig({ ...env, RELAY_CHAOS_TOKEN: TOKEN, CHAOS_GATE_TOKEN: TOKEN }),
    ).toThrow('CHAOS_GATE_TOKEN');
    expect(
      loadControllerConfig({ ...env, RELAY_CHAOS_TOKEN: TOKEN, CHAOS_GATE_TOKEN: 'g'.repeat(40) })
        .CHAOS_PORT,
    ).toBe(8096);
  });

  it('REQ-486: runs with no gate token, for a host with no Docker socket, and still checks one that is set', () => {
    const env = {
      DATABASE_URL: 'postgres://relay:relay@postgres:5432/relay',
      RELAY_CHAOS_TOKEN: TOKEN,
    };
    expect(loadControllerConfig(env).CHAOS_GATE_TOKEN).toBeUndefined();
    expect(() => loadControllerConfig({ ...env, CHAOS_GATE_TOKEN: 'short' })).toThrow(
      'CHAOS_GATE_TOKEN',
    );
  });

  it('REQ-490: restarts a killed worker inside the kill gap, and keeps mock latency under the step timeout', () => {
    const gateEnv = { CHAOS_GATE_TOKEN: 'g'.repeat(40), CHAOS_GATE_PROJECT: 'relay' };
    expect(loadGateConfig(gateEnv).CHAOS_RESTART_AFTER_MS).toBe(10_000);
    expect(() => loadGateConfig({ ...gateEnv, CHAOS_RESTART_AFTER_MS: '30000' })).toThrow(
      'CHAOS_RESTART_AFTER_MS',
    );
    expect(loadGateConfig({ ...gateEnv, CHAOS_RESTART_AFTER_MS: '0' }).CHAOS_RESTART_AFTER_MS).toBe(
      0,
    );
    const env = {
      DATABASE_URL: 'postgres://relay:relay@postgres:5432/relay',
      RELAY_CHAOS_TOKEN: TOKEN,
      CHAOS_GATE_TOKEN: 'g'.repeat(40),
    };
    expect(loadControllerConfig(env).RELAY_DEMO_MOCK_LATENCY_MS).toBe(0);
    expect(() => loadControllerConfig({ ...env, RELAY_DEMO_MOCK_LATENCY_MS: '5000' })).toThrow(
      'RELAY_DEMO_MOCK_LATENCY_MS',
    );
  });

  it('REQ-585: the email relay and the order reset are off unless the demo turns them on', () => {
    const env = {
      DATABASE_URL: 'postgres://relay:relay@postgres:5432/relay',
      RELAY_CHAOS_TOKEN: TOKEN,
      CHAOS_GATE_TOKEN: 'g'.repeat(40),
    };
    const config = loadControllerConfig(env);
    expect(config.RELAY_DEMO_EMAIL_PORT).toBe(0);
    expect(config.RELAY_DEMO_EMAIL_OUTAGE_MS).toBe(45_000);
    expect(config.RELAY_DEMO_ORDER_RESET).toBe(false);
    expect(
      loadControllerConfig({ ...env, RELAY_DEMO_ORDER_RESET: 'true' }).RELAY_DEMO_ORDER_RESET,
    ).toBe(true);
    for (const [name, bad] of [
      ['RELAY_DEMO_EMAIL_OUTAGE_MS', '60000'],
      ['RELAY_DEMO_ORDER_RESET', 'yes'],
    ] as const) {
      expect(() => loadControllerConfig({ ...env, [name]: bad })).toThrow(name);
    }
  });

  it('REQ-509: runs no scripted model unless the demo overlay names its port', () => {
    const env = {
      DATABASE_URL: 'postgres://relay:relay@postgres:5432/relay',
      RELAY_CHAOS_TOKEN: TOKEN,
      CHAOS_GATE_TOKEN: 'g'.repeat(40),
    };
    expect(loadControllerConfig(env)).toMatchObject({
      RELAY_DEMO_MODEL_PORT: 0,
      RELAY_DEMO_TEMPLATES_DIR: '/relay/templates',
    });
    expect(
      loadControllerConfig({ ...env, RELAY_DEMO_MODEL_PORT: '9212' }).RELAY_DEMO_MODEL_PORT,
    ).toBe(9212);
    expect(() => loadControllerConfig({ ...env, RELAY_DEMO_MODEL_PORT: '70000' })).toThrow(
      'RELAY_DEMO_MODEL_PORT',
    );
  });

  it('REQ-509: runs no mock GitHub by default, and needs a real token to run one', () => {
    const env = {
      DATABASE_URL: 'postgres://u:p@db:5432/relay',
      RELAY_CHAOS_TOKEN: 'c'.repeat(40),
      CHAOS_GATE_TOKEN: 'g'.repeat(40),
    };
    expect(loadControllerConfig(env).RELAY_DEMO_GITHUB_PORT).toBe(0);
    expect(() => loadControllerConfig({ ...env, RELAY_DEMO_GITHUB_PORT: '9213' })).toThrow(
      'RELAY_DEMO_GITHUB_TOKEN',
    );
    expect(() =>
      loadControllerConfig({
        ...env,
        RELAY_DEMO_GITHUB_PORT: '9213',
        RELAY_DEMO_GITHUB_TOKEN: 'short',
      }),
    ).toThrow('RELAY_DEMO_GITHUB_TOKEN');
    expect(
      loadControllerConfig({
        ...env,
        RELAY_DEMO_GITHUB_PORT: '9213',
        RELAY_DEMO_GITHUB_TOKEN: 't'.repeat(40),
      }),
    ).toMatchObject({ RELAY_DEMO_GITHUB_PORT: 9213, RELAY_DEMO_GITHUB_TOKEN: 't'.repeat(40) });
  });

  it("REQ-719: the mock GitHub ledger takes its own postgres login, or falls back to DATABASE_URL's", () => {
    const env = {
      DATABASE_URL: 'postgres://u:p@db:5432/relay',
      RELAY_CHAOS_TOKEN: 'c'.repeat(40),
    };
    expect(loadControllerConfig(env).RELAY_DEMO_LEDGER_DATABASE_URL).toBeUndefined();
    const own = `postgres://relay_demo_mock_login:${'0f'.repeat(16)}@db:5432/relay`;
    expect(
      loadControllerConfig({ ...env, RELAY_DEMO_LEDGER_DATABASE_URL: own })
        .RELAY_DEMO_LEDGER_DATABASE_URL,
    ).toBe(own);
    expect(() =>
      loadControllerConfig({ ...env, RELAY_DEMO_LEDGER_DATABASE_URL: 'mysql://u:p@db/relay' }),
    ).toThrow('RELAY_DEMO_LEDGER_DATABASE_URL');
  });

  it('REQ-719: the ledger login password, which compose puts into the URL raw, must be 32 or more hex characters', () => {
    const env = {
      DATABASE_URL: 'postgres://u:p@db:5432/relay',
      RELAY_CHAOS_TOKEN: 'c'.repeat(40),
    };
    // A pasted "/" or "@" would move the host; a short or non-hex value is not what the RUNBOOK makes.
    for (const password of ['secret', `${'0f'.repeat(16)}%2F`, 'a/b'.repeat(12), '0f'.repeat(8)])
      expect(
        () =>
          loadControllerConfig({
            ...env,
            RELAY_DEMO_LEDGER_DATABASE_URL: `postgres://relay_demo_mock_login:${password}@db:5432/relay`,
          }),
        password,
      ).toThrow('RELAY_DEMO_LEDGER_DATABASE_URL');
  });

  it('REQ-491: a gate 404 that is not its own refusal is a failed kill switch, not an unkillable worker', async () => {
    const wrongUrl = await controller('abc123def456:7:9f3a1c', {
      status: 404,
      retryAfter: null,
      error: 'not_found',
    });
    const res = await wrongUrl.call(`/runs/${RUN}/kill-worker`);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'gate_failed' });
    const notGate = await controller('abc123def456:7:9f3a1c', { status: 404, retryAfter: null });
    expect((await notGate.call(`/runs/${RUN}/kill-worker`)).status).toBe(502);
    const refused = await controller('abc123def456:7:9f3a1c', {
      status: 404,
      retryAfter: null,
      error: 'not_a_target',
    });
    const answer = await refused.call(`/runs/${RUN}/kill-worker`);
    expect(answer.status).toBe(409);
    expect(await answer.json()).toEqual({ error: 'worker_not_killable' });
  });

  it("REQ-491: reads the gate's error code, and none from a body that is not the gate's", async () => {
    const bodies = ['{"error":"not_a_target"}', '<html>404</html>'];
    const server = createServer((_req, res) => {
      res.writeHead(404);
      res.end(bodies.shift());
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const gate = gateOverHttp(`http://127.0.0.1:${String(port)}`, 'g'.repeat(40));
    expect(await gate.kill('abc123def456')).toEqual({
      status: 404,
      retryAfter: null,
      error: 'not_a_target',
    });
    expect((await gate.kill('abc123def456')).error).toBeNull();
  });

  it('REQ-491: the gate needs the compose project it may kill in, as a plain project name', () => {
    const gateEnv = { CHAOS_GATE_TOKEN: 'g'.repeat(40) };
    expect(() => loadGateConfig(gateEnv)).toThrow('CHAOS_GATE_PROJECT');
    for (const bad of ['', 'Relay', 'a b', '../x'])
      expect(() => loadGateConfig({ ...gateEnv, CHAOS_GATE_PROJECT: bad }), bad).toThrow(
        'CHAOS_GATE_PROJECT',
      );
    const config = loadGateConfig({ ...gateEnv, CHAOS_GATE_PROJECT: 'relay-demo_2' });
    expect(config.CHAOS_GATE_PROJECT).toBe('relay-demo_2');
    expect(config.CHAOS_GATE_STATE_FILE).toBeUndefined();
  });
});
