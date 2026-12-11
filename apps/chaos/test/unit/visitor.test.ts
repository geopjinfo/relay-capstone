import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createController, type GateClient } from '../../src/controller.js';
import type { EmailRelay, OutageStart } from '../../src/email-outage.js';
import {
  clientOf,
  countLedger,
  createVisitorRoutes,
  holdMockLatency,
  ledgerOverHttp,
  ledgerTally,
  visitorLimiter,
  visitorQueries,
  type LedgerEntry,
} from '../../src/visitor.js';

// REQ-490 part one: a trial visitor kills the worker holding its own run, through the
// controller's /demo routes, and reads the demo's counters.
const OPERATOR = 'c'.repeat(40);
const VISITOR = `rdv_${'A'.repeat(43)}`;
const OTHER = `rdv_${'B'.repeat(43)}`;
const RUN = 'run_0b9f0a52-7a3e-4d8e-9a43-3f1c2b7d5e10';
const hashOf = (t: string) => createHash('sha256').update(t).digest();

const seqOf = (e: unknown): number =>
  typeof e === 'object' && e !== null ? Number(Reflect.get(e, 'seq')) : 0;

const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

async function listen(handle: Parameters<typeof createServer>[1]): Promise<string> {
  const server = createServer(handle);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return `http://127.0.0.1:${String(port)}`;
}

async function demo(opts: {
  owner?: string | null;
  takeoverOwner?: string | null;
  answer?: Awaited<ReturnType<GateClient['kill']>>;
  ledgerFails?: boolean;
  holdersFails?: boolean;
  dbFails?: boolean;
  allow?: (client: string) => boolean;
  email?: EmailRelay;
  noGate?: boolean;
  leaseHolders?: { id: string; runs: number }[];
}) {
  const killed: string[] = [];
  const owns = new Map([[hashOf(VISITOR).toString('hex'), RUN]]);
  const handle = createController({
    token: OPERATOR,
    leaseOwnerOf: () => Promise.reject(new Error('operator path not used')),
    ...(opts.noGate === true
      ? {}
      : { gate: { kill: () => Promise.reject(new Error('operator path not used')) } }),
    log: pino({ level: 'silent' }),
    visitor: createVisitorRoutes({
      isVisitor: (hash) =>
        Promise.resolve(owns.has(hash.toString('hex')) || hash.equals(hashOf(OTHER))),
      ownsRun: (hash, runId) =>
        opts.dbFails === true
          ? Promise.reject(new Error('pool exhausted'))
          : Promise.resolve(owns.get(hash.toString('hex')) === runId),
      ...(opts.allow === undefined ? {} : { allow: opts.allow }),
      ...(opts.email === undefined ? {} : { email: opts.email }),
      leaseOwnerOf: () => {
        const owner =
          opts.takeoverOwner !== undefined && killed.length > 0 ? opts.takeoverOwner : opts.owner;
        return Promise.resolve(owner === undefined ? 'abc123def456:7:9f3a' : owner);
      },
      leaseHolders: () =>
        opts.holdersFails === true
          ? Promise.reject(new Error('busy'))
          : Promise.resolve(opts.leaseHolders ?? [{ id: 'abc123def456', runs: 1 }]),
      ...(opts.noGate === true
        ? {}
        : {
            gate: {
              kill: (target: string) => {
                killed.push(target);
                return Promise.resolve(opts.answer ?? { status: 200, retryAfter: null });
              },
            },
          }),
      ledger: () =>
        opts.ledgerFails === true
          ? Promise.reject(new Error('down'))
          : Promise.resolve({ executed: 3, replayed: 1, duplicates: 0 }),
      log: pino({ level: 'silent' }),
    }),
  });
  const base = await listen((req, res) => void handle(req, res));
  const call = (path: string, token: string | null = VISITOR, method = 'POST') =>
    fetch(`${base}${path}`, {
      method,
      headers: token === null ? {} : { authorization: `Bearer ${token}` },
    });
  return { call, killed };
}

describe('REQ-490: the chaos demo visitor routes', () => {
  it('REQ-490: a visitor kills the worker holding its own run, and the kill is counted', async () => {
    const d = await demo({});
    const res = await d.call(`/demo/runs/${RUN}/kill-worker`);
    expect(res.status).toBe(202);
    expect(d.killed).toEqual(['abc123def456']);
    const stats = await d.call('/demo/stats', VISITOR, 'GET');
    expect(stats.status).toBe(200);
    expect(stats.headers.get('cache-control')).toBe('no-store');
    const body: unknown = await stats.json();
    expect(body).toMatchObject({
      kills: 1,
      executed: 3,
      replayed: 1,
      duplicates: 0,
      workers: [{ id: 'abc123def456', runs: 1 }],
      last_kill: {
        run_id: RUN,
        worker: 'abc123def456',
        taken_over_by: null,
      },
    });
    const last: unknown =
      typeof body === 'object' && body !== null ? Reflect.get(body, 'last_kill') : null;
    const at: unknown = typeof last === 'object' && last !== null ? Reflect.get(last, 'at') : null;
    expect(typeof at).toBe('string');
  });

  it("REQ-490: stats list the workers holding leases and the visitor's own last kill with its takeover", async () => {
    const d = await demo({
      takeoverOwner: 'def456abc123:4:zz',
      leaseHolders: [{ id: 'def456abc123', runs: 1 }],
    });
    await d.call(`/demo/runs/${RUN}/kill-worker`);
    const res = await d.call('/demo/stats', VISITOR, 'GET');
    expect(await res.json()).toMatchObject({
      workers: [{ id: 'def456abc123', runs: 1 }],
      last_kill: {
        run_id: RUN,
        worker: 'abc123def456',
        taken_over_by: 'def456abc123',
      },
    });
  });

  it("REQ-490: another visitor's stats never show my kill", async () => {
    const d = await demo({ takeoverOwner: 'def456abc123:4:zz' });
    await d.call(`/demo/runs/${RUN}/kill-worker`);
    const mine = await d.call('/demo/stats', VISITOR, 'GET');
    expect(await mine.json()).toMatchObject({ last_kill: { run_id: RUN } });
    const theirs = await d.call('/demo/stats', OTHER, 'GET');
    expect(await theirs.json()).toMatchObject({ last_kill: null });
  });

  it('REQ-490: stats omit workers and last_kill without a gate', async () => {
    const d = await demo({ noGate: true });
    const stats = await d.call('/demo/stats', VISITOR, 'GET');
    const body: unknown = await stats.json();
    expect(body).not.toHaveProperty('workers');
    expect(body).not.toHaveProperty('last_kill');
  });

  it('REQ-486: without a gate the kill routes answer 404 kill_unavailable, and the counters say so', async () => {
    const d = await demo({ noGate: true });
    const res = await d.call(`/demo/runs/${RUN}/kill-worker`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: { code: 'kill_unavailable', message: 'This demo has no kill switch' },
    });
    const operator = await d.call(`/runs/${RUN}/kill-worker`, OPERATOR);
    expect(operator.status).toBe(404);
    expect(await operator.json()).toEqual({ error: 'kill_unavailable' });
    expect(d.killed).toEqual([]);
    const stats = await d.call('/demo/stats', VISITOR, 'GET');
    expect(await stats.json()).toEqual({
      kills: 0,
      executed: 3,
      replayed: 1,
      duplicates: 0,
      kill_available: false,
    });
  });

  it('REQ-490: another visitor, the operator token or no token kills nothing', async () => {
    const d = await demo({});
    expect((await d.call(`/demo/runs/${RUN}/kill-worker`, OTHER)).status).toBe(404);
    expect((await d.call(`/demo/runs/${RUN}/kill-worker`, OPERATOR)).status).toBe(401);
    expect((await d.call(`/demo/runs/${RUN}/kill-worker`, null)).status).toBe(401);
    expect((await d.call('/demo/stats', OPERATOR, 'GET')).status).toBe(401);
    expect((await d.call(`/demo/runs/run_1';--/kill-worker`)).status).toBe(404);
    expect((await d.call(`/demo/runs/${RUN}/kill-worker`, VISITOR, 'GET')).status).toBe(404);
    expect(d.killed).toEqual([]);
  });

  it('REQ-491: a gate answer that is not its own refusal shows visitors a failed kill switch', async () => {
    for (const answer of [
      { status: 404, retryAfter: null, error: 'not_found' },
      { status: 404, retryAfter: null },
      { status: 503, retryAfter: null, error: 'gate_state_unavailable' },
    ]) {
      const d = await demo({ answer });
      const res = await d.call(`/demo/runs/${RUN}/kill-worker`);
      expect(res.status, JSON.stringify(answer)).toBe(502);
      expect(await res.json()).toMatchObject({ error: { code: 'gate_failed' } });
    }
  });

  it('REQ-490: a run with no lease, a worker outside the demo and the 30 s gap are refused', async () => {
    expect((await (await demo({ owner: null })).call(`/demo/runs/${RUN}/kill-worker`)).status).toBe(
      409,
    );
    const outside = await demo({
      answer: { status: 404, retryAfter: null, error: 'not_a_target' },
    });
    const refused = await outside.call(`/demo/runs/${RUN}/kill-worker`);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: 'worker_not_killable' } });
    const soon = await demo({ answer: { status: 429, retryAfter: '21' } });
    const res = await soon.call(`/demo/runs/${RUN}/kill-worker`);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('21');
    const stats = await soon.call('/demo/stats', VISITOR, 'GET');
    expect(await stats.json()).toMatchObject({ kills: 0 });
  });

  it('REQ-490: answers errors in the api shape, so the console reads their codes', async () => {
    const d = await demo({ owner: null });
    const res = await d.call(`/demo/runs/${RUN}/kill-worker`);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: { code: 'not_leased', message: 'No worker holds this run right now' },
    });
    const lapsed = await d.call('/demo/stats', `rdv_${'L'.repeat(43)}`, 'GET');
    expect(await lapsed.json()).toMatchObject({ error: { code: 'unauthorized' } });
  });

  it('REQ-490: a lapsed token is told to start again, not that its run is gone', async () => {
    const d = await demo({});
    const lapsed = `rdv_${'L'.repeat(43)}`;
    expect((await d.call(`/demo/runs/${RUN}/kill-worker`, lapsed)).status).toBe(401);
    expect((await d.call('/demo/stats', lapsed, 'GET')).status).toBe(401);
    expect(d.killed).toEqual([]);
  });

  it('REQ-490: a database failure answers 503, not a gate failure', async () => {
    const d = await demo({ dbFails: true });
    const res = await d.call(`/demo/runs/${RUN}/kill-worker`);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: 'unavailable' } });
  });

  it('REQ-490: a caller over its request budget gets 429 before any token check', async () => {
    let checked = 0;
    const d = await demo({
      allow: () => {
        checked += 1;
        return checked <= 1;
      },
    });
    expect((await d.call('/demo/stats', VISITOR, 'GET')).status).toBe(200);
    const res = await d.call('/demo/stats', VISITOR, 'GET');
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
  });

  it('REQ-490: the limiter counts per address and resets each window', () => {
    let now = 0;
    const allow = visitorLimiter(2, 60_000, () => now);
    expect([allow('203.0.113.7'), allow('203.0.113.7'), allow('203.0.113.7')]).toEqual([
      true,
      true,
      false,
    ]);
    expect(allow('198.51.100.1')).toBe(true);
    now = 60_000;
    expect(allow('203.0.113.7')).toBe(true);
  });

  it('REQ-490: the limiter keys on the address the edge appended, not one the caller sent', async () => {
    const seen: string[] = [];
    const d = await demo({
      allow: (client) => {
        seen.push(client);
        return true;
      },
    });
    await d.call('/demo/stats', VISITOR, 'GET');
    expect(seen).toEqual(['127.0.0.1']);
    const base = await listen((req, res) => {
      seen.push(clientOf(req));
      res.end();
    });
    await fetch(base, { headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.7' } });
    expect(seen.at(-1)).toBe('203.0.113.7');
  });

  it('REQ-490: an unreadable worker list leaves the counters available', async () => {
    const d = await demo({ holdersFails: true });
    const res = await d.call('/demo/stats', VISITOR, 'GET');
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ kills: 0, executed: 3, replayed: 1, duplicates: 0 });
    expect(body).not.toHaveProperty('workers');
  });

  it('REQ-490: an unreadable ledger answers 503, not a gate failure', async () => {
    const d = await demo({ ledgerFails: true });
    const res = await d.call('/demo/stats', VISITOR, 'GET');
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: 'ledger_unavailable' } });
  });
});

describe('REQ-490: the demo counters', () => {
  const entry = (
    seq: number,
    key: string | null,
    over: Partial<LedgerEntry> = {},
  ): LedgerEntry => ({
    seq,
    action: 'create_shipment',
    idempotency_key: key,
    replayed: false,
    status: 201,
    ...over,
  });

  it('REQ-490: a duplicate is one key carried out twice, not two runs sending the same order', () => {
    expect(
      countLedger([
        entry(1, 'run_a:3'),
        entry(2, 'run_b:3'),
        entry(3, 'run_a:3', { replayed: true }),
        entry(4, 'run_c:3', { status: 500 }),
        entry(5, null),
      ]),
    ).toEqual({ executed: 3, replayed: 1, duplicates: 0 });
    expect(countLedger([entry(1, 'run_a:3'), entry(2, 'run_a:3')]).duplicates).toBe(1);
  });

  it('REQ-490: reads the mock world ledger at most once per window, from the last seq on', async () => {
    const ledger: unknown[] = [entry(1, 'run_a:3'), { junk: true }];
    const asked: string[] = [];
    const base = await listen((req, res) => {
      const url = new URL(req.url ?? '/', 'http://mock');
      asked.push(url.searchParams.get('since') ?? '');
      const since = Number(url.searchParams.get('since'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          entries: ledger.filter((e) => since === 0 || seqOf(e) > since),
        }),
      );
    });
    let now = 0;
    const read = ledgerOverHttp(base, 5_000, 1_000, () => now, 60_000);
    expect(await read()).toEqual({ executed: 1, replayed: 0, duplicates: 0 });
    await read();
    expect(asked).toEqual(['0']);
    ledger.push(entry(2, 'run_a:3', { replayed: true }), entry(3, 'run_a:3'));
    now = 6_000;
    expect(await read()).toEqual({ executed: 2, replayed: 1, duplicates: 1 });
    expect(asked).toEqual(['0', '1']);
  });

  it('REQ-490: two reads at once share one fetch and count each entry once', async () => {
    let fetches = 0;
    const base = await listen((_req, res) => {
      fetches += 1;
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ entries: [entry(1, 'run_a:3'), entry(2, 'run_b:3')] }));
      }, 20);
    });
    const read = ledgerOverHttp(base, 5_000, 1_000);
    const [a, b] = await Promise.all([read(), read()]);
    expect(fetches).toBe(1);
    expect(a).toEqual({ executed: 2, replayed: 0, duplicates: 0 });
    expect(b).toEqual(a);
  });

  it('REQ-585: totals carry across a reset the demo made, and the new ledger counts from seq 0', async () => {
    let ledger: unknown[] = [entry(1, 'run_a:3'), entry(2, 'run_b:3')];
    const asked: string[] = [];
    const base = await listen((req, res) => {
      const url = new URL(req.url ?? '/', 'http://mock');
      asked.push(url.searchParams.get('since') ?? '');
      const since = Number(url.searchParams.get('since'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ entries: ledger.filter((e) => seqOf(e) > since) }));
    });
    const now = 0;
    const read = ledgerOverHttp(base, 5_000, 1_000, () => now, 60_000);
    expect(await read()).toEqual({ executed: 2, replayed: 0, duplicates: 0 });
    ledger = [entry(1, 'run_c:3')];
    read.carryOver();
    // Carried at once, without waiting for the read window or the rebuild.
    expect(await read()).toEqual({ executed: 3, replayed: 0, duplicates: 0 });
    expect(asked).toEqual(['0', '0']);
  });

  it('REQ-585: the counters say when the demo is waiting to reset its refunded orders', async () => {
    let resetting = true;
    const handle = createController({
      token: OPERATOR,
      leaseOwnerOf: () => Promise.resolve(null),
      gate: { kill: () => Promise.reject(new Error('not used')) },
      log: pino({ level: 'silent' }),
      visitor: createVisitorRoutes({
        isVisitor: (hash) => Promise.resolve(hash.equals(hashOf(VISITOR))),
        ownsRun: () => Promise.resolve(false),
        leaseOwnerOf: () => Promise.resolve(null),
        leaseHolders: () => Promise.resolve([]),
        gate: { kill: () => Promise.reject(new Error('not used')) },
        ledger: () => Promise.resolve({ executed: 0, replayed: 0, duplicates: 0 }),
        log: pino({ level: 'silent' }),
        ordersResetting: () => resetting,
      }),
    });
    const base = await listen((req, res) => void handle(req, res));
    const stats = async (): Promise<unknown> =>
      (
        await fetch(`${base}/demo/stats`, { headers: { authorization: `Bearer ${VISITOR}` } })
      ).json();
    expect(await stats()).toMatchObject({ orders_resetting: true });
    resetting = false;
    expect(await stats()).toMatchObject({ orders_resetting: false });
  });

  it('REQ-490: an entry handed back twice is counted once', () => {
    const tally = ledgerTally();
    tally.add([entry(1, 'run_a:3'), entry(2, 'run_b:3')]);
    tally.add([entry(2, 'run_b:3'), entry(3, 'run_c:3')]);
    expect(tally.counts()).toEqual({ executed: 3, replayed: 0, duplicates: 0 });
  });

  it('REQ-490: reads the whole ledger again after the rebuild window, so a restart is seen', async () => {
    let ledger: unknown[] = [entry(1, 'run_a:3'), entry(2, 'run_b:3'), entry(3, 'run_c:3')];
    const asked: string[] = [];
    const base = await listen((req, res) => {
      const url = new URL(req.url ?? '/', 'http://mock');
      asked.push(url.searchParams.get('since') ?? '');
      const since = Number(url.searchParams.get('since'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          entries: ledger.filter((e) => since === 0 || seqOf(e) > since),
        }),
      );
    });
    let now = 0;
    const read = ledgerOverHttp(base, 5_000, 1_000, () => now, 60_000);
    expect((await read()).executed).toBe(3);
    // The mock world restarted: its ledger starts again at seq 1.
    ledger = [entry(1, 'run_d:3')];
    now = 6_000;
    expect((await read()).executed).toBe(3);
    now = 61_000;
    expect(await read()).toEqual({ executed: 1, replayed: 0, duplicates: 0 });
    expect(asked).toEqual(['0', '3', '0']);
  });

  it('REQ-490: holds the mock world latency so a step stays leased long enough to kill', async () => {
    const bodies: unknown[] = [];
    const base = await listen((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString()));
      req.on('end', () => {
        const body: unknown = JSON.parse(raw);
        bodies.push({ method: req.method, url: req.url, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    const stop = holdMockLatency(base, 3_000, pino({ level: 'silent' }), 20);
    await vi.waitFor(() => {
      expect(bodies.length).toBeGreaterThanOrEqual(2);
    });
    stop();
    expect(bodies[0]).toEqual({
      method: 'POST',
      url: '/admin/config',
      body: { latency_ms: 3_000 },
    });
  });

  it('REQ-490: checks the visitor and the run with one statement each, live tokens only', async () => {
    const seen: { text: string; values: readonly unknown[] }[] = [];
    const q = visitorQueries({
      query: (text, values) => {
        seen.push({ text, values });
        return Promise.resolve({ rows: [{ '?column?': 1 }] });
      },
    });
    expect(await q.ownsRun(hashOf(VISITOR), RUN)).toBe(true);
    expect(await q.isVisitor(hashOf(VISITOR))).toBe(true);
    for (const s of seen) expect(s.text).toContain('expires_at > now()');
    expect(seen[0]?.values).toEqual([hashOf(VISITOR), RUN]);
  });
});

describe('REQ-585: the demo email outage switch', () => {
  // A stand-in for the relay: only the switch and its state matter to the routes.
  function stubRelay(answers: OutageStart[]): EmailRelay & { starts: number } {
    let down: number | null = null;
    const relay = {
      starts: 0,
      start: () => Promise.resolve(),
      outage: () => {
        relay.starts++;
        const next = answers.shift() ?? { ok: false, retryAfterMs: 60_000 };
        if (next.ok) down = next.downUntil;
        return next;
      },
      downUntil: () => down,
      port: 0,
      stop: () => undefined,
    };
    return relay;
  }

  it('REQ-585: a visitor takes email down, and the counters say until when', async () => {
    const until = Date.parse('2026-12-08T10:00:45Z');
    const email = stubRelay([{ ok: true, downUntil: until }]);
    const d = await demo({ email });
    const before: unknown = await (await d.call('/demo/stats', VISITOR, 'GET')).json();
    expect(before).toMatchObject({ email_down_until: null });
    const res = await d.call('/demo/email-outage');
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ email_down_until: '2026-12-08T10:00:45.000Z' });
    const after: unknown = await (await d.call('/demo/stats', VISITOR, 'GET')).json();
    expect(after).toMatchObject({ email_down_until: '2026-12-08T10:00:45.000Z' });
  });

  it('REQ-585: a second outage within the minute is refused with when to try again', async () => {
    const email = stubRelay([{ ok: false, retryAfterMs: 12_300 }]);
    const d = await demo({ email });
    const res = await d.call('/demo/email-outage');
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('13');
    expect(await res.json()).toMatchObject({ error: { code: 'too_soon' } });
  });

  it('REQ-585: only a live visitor can switch it, and without a relay the route does not exist', async () => {
    const email = stubRelay([{ ok: true, downUntil: 1 }]);
    const d = await demo({ email });
    expect((await d.call('/demo/email-outage', OPERATOR)).status).toBe(401);
    expect((await d.call('/demo/email-outage', null)).status).toBe(401);
    // Well formed but not a live visitor: a lapsed token.
    expect((await d.call('/demo/email-outage', `rdv_${'C'.repeat(43)}`)).status).toBe(401);
    expect((await d.call('/demo/email-outage', VISITOR, 'GET')).status).toBe(404);
    expect(email.starts).toBe(0);
    const bare = await demo({});
    expect((await bare.call('/demo/email-outage')).status).toBe(404);
    expect(await (await bare.call('/demo/stats', VISITOR, 'GET')).json()).not.toHaveProperty(
      'email_down_until',
    );
  });
});
