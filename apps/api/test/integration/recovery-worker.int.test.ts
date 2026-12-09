import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { RecoveryChild } from '@relay/contract';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AUTH, type ApiHarness } from '../support/api-harness.js';
import {
  LOCK_WAIT_MS,
  startMockWorld,
  type MockWorld,
} from '../../../../test/harness/mock-world.js';
import {
  checkedFirstRecoverySource,
  failedRecoverySource,
  startRecoveryApi,
} from '../support/recovery-fixture.js';
import { refusedAddress } from '../../../../test/harness/refused-port.js';
import { isMsg, spawnWorker } from '../../../../test/harness/worker-process.js';

let api: ApiHarness;
let world: MockWorld;
beforeAll(async () => {
  api = await startRecoveryApi({ env: { RELAY_PROFILE: 'production', RELAY_RECOVERY: 'true' } });
  world = await startMockWorld();
}, LOCK_WAIT_MS + 60_000);
afterAll(async () => {
  await world.stop();
  await api.close();
});

function runWorker(extra: Record<string, string> = {}) {
  return spawnWorker('../../apps/worker/src/main.ts', {
    ...extra,
    NODE_ENV: 'test',
    RELAY_PROFILE: 'production',
    DATABASE_URL: api.tdb.url,
    WORKER_POLL_MS: '100',
    LOG_LEVEL: 'info',
    AI_API_KEY: 'mock-key',
    AI_MODEL: 'alpha-small',
    MOCK_WORLD_URL: world.url,
  });
}

async function recover(source: string): Promise<string> {
  const response = await api.app.inject({
    method: 'POST',
    url: `/runs/${source}/recover`,
    headers: AUTH,
    payload: { confirm: true },
  });
  expect(response.statusCode, response.body).toBe(202);
  return RecoveryChild.parse(response.json()).run_id;
}

describe('worker recovery from committed prefix', { timeout: 40_000 }, () => {
  it('REQ-581: the ledger never dispatches carried effects and the whole run counts toward the cap', async () => {
    const { source } = await failedRecoverySource(api.tdb.pool, { maxSteps: 2 });
    const recorded = await fetch(`${world.url}/chat/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': `${source}:1` },
      body: JSON.stringify({ channel: '#x', message: 'first' }),
    });
    expect(recorded.ok).toBe(true);
    const child = await recover(source);
    const worker = runWorker();
    try {
      await worker.waitFor(isMsg('run checkpointed final', { run_id: child }));
      expect(await (await fetch(`${world.url}/admin/ledger`)).json()).toMatchObject({
        count: 2,
        entries: [
          { idempotency_key: `${source}:1`, payload: { message: 'first' } },
          { idempotency_key: `${child}:2`, payload: { message: 'from-first' } },
        ],
      });
      const run = await api.tdb.pool.query(
        `SELECT status, steps_executed, error->>'code' AS error FROM runs WHERE id = $1`,
        [child],
      );
      expect(run.rows).toEqual([
        { status: 'failed', steps_executed: 2, error: 'max_steps_exceeded' },
      ]);
    } finally {
      await worker.kill();
    }
  });

  it('REQ-581: re-asks an unconsumed gate with its literal message and follows the saved continuation', async () => {
    const { source } = await failedRecoverySource(api.tdb.pool, { gate: true });
    const child = await recover(source);
    const worker = runWorker();
    try {
      await worker.waitFor(isMsg('run checkpointed final', { run_id: child }));
      const approvals = await api.tdb.pool.query<{
        id: string;
        run_id: string;
        step_seq: number;
        status: string;
        message: string;
      }>(`SELECT id, run_id, step_seq, status, message FROM approvals WHERE run_id = $1`, [child]);
      expect(approvals.rows).toHaveLength(1);
      const pending = approvals.rows[0];
      expect(pending?.id).toMatch(/^apr_/);
      expect(pending).toMatchObject({
        run_id: child,
        step_seq: 4,
        status: 'pending',
        message: 'Approve {{literal}} for A',
      });
      const id = pending?.id;
      if (id === undefined) throw new Error('missing re-asked approval');
      const approval = await api.app.inject({
        method: 'POST',
        url: `/approvals/${id}/approve`,
        headers: AUTH,
        payload: {},
      });
      expect(approval.statusCode, approval.body).toBe(200);
      await worker.waitFor(isMsg('run ended', { run_id: child, status: 'succeeded' }));
      const steps = await api.tdb.pool.query(
        `SELECT node_id FROM steps WHERE run_id = $1 ORDER BY step_seq`,
        [child],
      );
      expect(steps.rows.map((s: { node_id: string }) => s.node_id)).toEqual([
        'first',
        'gate',
        'ordinary',
        'gate',
        'retry',
        'tail',
      ]);
    } finally {
      await worker.kill();
    }
  });
  it.each([false, true])(
    'REQ-581: a local send refusal supplies proof only for a fresh dispatch (reclaimed %s)',
    async (reclaimed) => {
      const { source } = await failedRecoverySource(api.tdb.pool);
      const url = new URL(world.url);
      url.hostname = '127.0.0.1'; // The worker's mock allowlist uses the separate localhost name.
      url.pathname = '/chat/message';
      const body = { channel: '#x', message: 'prior send' };
      const node = {
        id: 'retry',
        type: 'http_request',
        params: { method: 'POST', url: url.toString(), body },
        next: null,
      };
      await api.tdb.pool.query(
        `UPDATE runs SET status = 'running', finished_at = NULL, steps_executed = $2,
           definition_snapshot = jsonb_set(definition_snapshot, '{nodes,1}', $3)
         WHERE id = $1`,
        [source, reclaimed ? 2 : 1, node],
      );
      if (reclaimed) {
        await api.tdb.pool.query('DELETE FROM steps WHERE run_id = $1 AND step_seq = 2', [source]);
        await api.tdb.pool.query(
          `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, idempotency_key)
           VALUES ($1, 2, 'retry', 'http_request', 'dispatching', $1 || ':2')`,
          [source],
        );
        await api.tdb.pool.query(
          `UPDATE jobs SET state = 'leased', lease_owner = 'lost-worker', lease_version = 1,
             lease_expires_at = now() - interval '1 second' WHERE run_id = $1`,
          [source],
        );
        const sent = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'idempotency-key': `${source}:2` },
          body: JSON.stringify(body),
        });
        expect(sent.ok).toBe(true);
      } else {
        await api.tdb.pool.query('DELETE FROM steps WHERE run_id = $1 AND step_seq = 2', [source]);
        await api.tdb.pool.query(
          `UPDATE jobs SET state = 'ready', run_at = now() WHERE run_id = $1`,
          [source],
        );
      }
      const worker = runWorker();
      try {
        await worker.waitFor(
          isMsg('run ended', {
            run_id: source,
            status: 'failed',
            error_code: 'destination_blocked',
          }),
        );
        const attempt = await api.tdb.pool.query(
          'SELECT attempt, dispatch_state FROM steps WHERE run_id = $1 AND step_seq = 2',
          [source],
        );
        expect(attempt.rows).toEqual([
          {
            attempt: 1,
            dispatch_state: reclaimed ? 'unknown' : 'no_effect',
          },
        ]);
        const preview = await api.app.inject({
          method: 'GET',
          url: `/runs/${source}/recover`,
          headers: AUTH,
        });
        expect(preview.statusCode, preview.body).toBe(200);
        expect(preview.json()).toMatchObject(
          reclaimed
            ? { outcome: 'ineligible', reason: 'unknown_dispatch_outcome' }
            : { outcome: 'eligible' },
        );
      } finally {
        await worker.kill();
      }
    },
  );
});

function portOf(server: Server): number {
  const address: AddressInfo | string | null = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

// An email host that takes one request and drops it after reading it, then cuts every later
// connection before a request is read. It keeps its port, so no other test's server can take it
// and answer the retry (D-1901).
async function dropsEveryRequest(): Promise<{
  url: string;
  seen: () => number;
  close: () => void;
}> {
  let seen = 0;
  const server = createServer((req) => {
    seen++;
    req.resume();
    req.on('end', () => {
      req.socket.destroy();
    });
  });
  server.on('connection', (socket) => {
    if (seen > 0) socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = portOf(server);
  return {
    url: `http://127.0.0.1:${String(port)}`,
    seen: () => seen,
    close: () => {
      server.close();
    },
  };
}

describe('REQ-585: a connection that was never made', { timeout: 40_000 }, () => {
  it.each(['fresh', 'dropped', 'reclaimed'] as const)(
    'REQ-585: proves no effect only when no attempt could have reached the host (%s)',
    async (mode) => {
      const { source } = await failedRecoverySource(api.tdb.pool);
      const dropped = mode === 'dropped';
      const host = dropped ? await dropsEveryRequest() : await refusedAddress();
      const node = {
        id: 'retry',
        type: 'notify',
        params: { channel: 'email', to: 'ops@example.com', message: 'm' },
        next: null,
      };
      await api.tdb.pool.query(
        `UPDATE runs SET status = 'running', finished_at = NULL, steps_executed = $2,
           definition_snapshot = jsonb_set(definition_snapshot, '{nodes,1}', $3)
         WHERE id = $1`,
        [source, mode === 'reclaimed' ? 2 : 1, node],
      );
      await api.tdb.pool.query('DELETE FROM steps WHERE run_id = $1 AND step_seq = 2', [source]);
      if (mode === 'reclaimed') {
        // A lost lease holder may have sent before dying: a refusal now can't prove its send.
        await api.tdb.pool.query(
          `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, idempotency_key)
           VALUES ($1, 2, 'retry', 'notify', 'dispatching', $1 || ':2')`,
          [source],
        );
        await api.tdb.pool.query(
          `UPDATE jobs SET state = 'leased', lease_owner = 'lost-worker', lease_version = 1,
             lease_expires_at = now() - interval '1 second' WHERE run_id = $1`,
          [source],
        );
      } else {
        await api.tdb.pool.query(
          `UPDATE jobs SET state = 'ready', run_at = now() WHERE run_id = $1`,
          [source],
        );
      }
      // Two attempts: a retry after a refusal must keep the proof, and must not make it.
      const worker = runWorker({
        NOTIFY_EMAIL_URL: host.url,
        HTTP_MAX_RETRIES: '1',
        RETRY_BASE_MS: '50',
        RETRY_CAP_MS: '50',
      });
      try {
        await worker.waitFor(
          isMsg('run ended', { run_id: source, status: 'failed', error_code: 'upstream_network' }),
        );
        if ('seen' in host) expect(host.seen()).toBe(1);
        const step = await api.tdb.pool.query(
          'SELECT attempt, dispatch_state FROM steps WHERE run_id = $1 AND step_seq = 2',
          [source],
        );
        expect(step.rows).toEqual([
          { attempt: 2, dispatch_state: mode === 'fresh' ? 'no_effect' : 'unknown' },
        ]);
        const preview = await api.app.inject({
          method: 'GET',
          url: `/runs/${source}/recover`,
          headers: AUTH,
        });
        expect(preview.statusCode, preview.body).toBe(200);
        expect(preview.json()).toMatchObject(
          mode === 'fresh'
            ? { outcome: 'eligible' }
            : { outcome: 'ineligible', reason: 'unknown_dispatch_outcome' },
        );
      } finally {
        await worker.kill();
        if ('close' in host) host.close();
      }
    },
  );
});

const Ledger = z.object({
  entries: z.array(z.object({ action: z.string(), idempotency_key: z.string() })),
});

describe('REQ-481: worker recovery of a checked-first send', { timeout: 40_000 }, () => {
  it.each([true, false])(
    'REQ-481: the lookup decides whether the refund is sent again (landed %s)',
    async (landed) => {
      await world.reset();
      // The mock world's own origin is on the worker's SSRF allowlist.
      const { source } = await checkedFirstRecoverySource(api.tdb.pool, {
        lookupUrl: `${world.url}/orders/ord_2003`,
      });
      if (landed) {
        const sent = await fetch(`${world.url}/orders/ord_2003/refund`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'idempotency-key': `${source}:4` },
          body: '{}',
        });
        expect(sent.ok).toBe(true);
      }
      const child = await recover(source);
      const worker = runWorker();
      try {
        await worker.waitFor(isMsg('run checkpointed final', { run_id: child }));
        const pending = await api.tdb.pool.query<{ id: string; step_seq: number }>(
          `SELECT id, step_seq FROM approvals WHERE run_id = $1 AND status = 'pending'`,
          [child],
        );
        expect(pending.rows.map((r) => r.step_seq)).toEqual([2]);
        const approval = await api.app.inject({
          method: 'POST',
          url: `/approvals/${pending.rows[0]?.id ?? ''}/approve`,
          headers: AUTH,
          payload: {},
        });
        expect(approval.statusCode, approval.body).toBe(200);
        await worker.waitFor(isMsg('run ended', { run_id: child, status: 'succeeded' }));
        const steps = await api.tdb.pool.query<{ node_id: string }>(
          `SELECT node_id FROM steps WHERE run_id = $1 ORDER BY step_seq`,
          [child],
        );
        expect(steps.rows.map((s) => s.node_id)).toEqual(
          landed
            ? ['gate', 'gate', 'refund_lookup', 'refund_check', 'done']
            : ['gate', 'gate', 'refund_lookup', 'refund_check', 'refund', 'done'],
        );
        const ledger = Ledger.parse(await (await fetch(`${world.url}/admin/ledger`)).json());
        const refunds = ledger.entries.filter((e) => e.action === 'order.refund');
        expect(refunds.map((e) => e.idempotency_key)).toEqual([
          landed ? `${source}:4` : `${child}:5`,
        ]);
      } finally {
        await worker.kill();
      }
    },
  );
});
