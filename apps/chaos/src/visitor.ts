import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Logger } from 'pino';
import { killOutcome, type GateClient, type LeaseHolder, type Queryable } from './controller.js';
import type { EmailRelay } from './email-outage.js';
import { send } from './http.js';

/** The hosted trial's visitor token (REQ-486): `rdv_` and 32 random bytes in base64url. */
const VISITOR_TOKEN = /^rdv_[A-Za-z0-9_-]{43}$/;
const RUN_PATH = /^\/demo\/runs\/(run_[0-9a-f-]{36})\/kill-worker$/;

/** One mock-world ledger entry, as `/admin/ledger` lists it. */
export interface LedgerEntry {
  readonly seq: number;
  readonly action: string;
  readonly idempotency_key: string | null;
  readonly replayed: boolean;
  readonly status?: number;
}

export interface LedgerCounts {
  /** Side effects the mock world carried out. */
  readonly executed: number;
  /** Repeats it answered from its key store instead of acting again. */
  readonly replayed: number;
  /** Keys it acted on more than once: the number the demo exists to keep at zero. */
  readonly duplicates: number;
}

/**
 * Relay sends `{run_id}:{step_seq}` as the key, unique per step of a run, so one key carried out
 * twice is a step done twice. Grouping by key rather than by payload keeps two visitors who send
 * the same sample order from counting as a duplicate.
 */
export function countLedger(entries: readonly LedgerEntry[]): LedgerCounts {
  const tally = ledgerTally();
  tally.add(entries);
  return tally.counts();
}

/** The same counts, kept as entries arrive, so the ledger is read from the last seq on. */
export function ledgerTally() {
  const perKey = new Map<string, number>();
  let executed = 0;
  let replayed = 0;
  let duplicates = 0;
  let lastSeq = 0;
  return {
    get lastSeq() {
      return lastSeq;
    },
    add(entries: readonly LedgerEntry[]): void {
      for (const e of entries) {
        // A read that overlaps another can hand back entries already counted.
        if (e.seq <= lastSeq) continue;
        lastSeq = e.seq;
        if (e.replayed) {
          replayed += 1;
          continue;
        }
        const status = e.status ?? 200;
        if (status < 200 || status >= 300) continue;
        executed += 1;
        if (e.idempotency_key === null || e.idempotency_key === '') continue;
        const seen = (perKey.get(e.idempotency_key) ?? 0) + 1;
        perKey.set(e.idempotency_key, seen);
        if (seen === 2) duplicates += 1;
      }
    },
    counts(): LedgerCounts {
      return { executed, replayed, duplicates };
    },
  };
}

/** The caller's address: the edge appends it to `x-forwarded-for`, so the last hop is it. */
export function clientOf(req: IncomingMessage): string {
  const hops = String(req.headers['x-forwarded-for'] ?? '').split(',');
  const last = hops[hops.length - 1]?.trim() ?? '';
  return last !== '' ? last : (req.socket.remoteAddress ?? '');
}

/**
 * A fixed window per client address, so random tokens can't keep the controller's small database
 * pool busy. The map is dropped each window, so it never holds more than one window's callers.
 */
export function visitorLimiter(perWindow = 60, windowMs = 60_000, now: () => number = Date.now) {
  let windowStart = now();
  let seen = new Map<string, number>();
  return (client: string): boolean => {
    const t = now();
    if (t - windowStart >= windowMs) {
      windowStart = t;
      seen = new Map();
    }
    const n = (seen.get(client) ?? 0) + 1;
    seen.set(client, n);
    return n <= perWindow;
  };
}

export interface VisitorOptions {
  /** Whether this token belongs to a live visitor who started this run. */
  readonly ownsRun: (tokenHash: Buffer, runId: string) => Promise<boolean>;
  /** Whether this token belongs to a live visitor. */
  readonly isVisitor: (tokenHash: Buffer) => Promise<boolean>;
  readonly leaseOwnerOf: (runId: string) => Promise<string | null>;
  readonly leaseHolders: () => Promise<LeaseHolder[]>;
  /** The kill switch; without one (a host with no Docker socket) there is no kill route. */
  readonly gate?: GateClient;
  readonly ledger: () => Promise<LedgerCounts>;
  readonly log: Logger;
  /** False when this caller has made too many requests; defaults to 60 a minute per address. */
  readonly allow?: (client: string) => boolean;
  /** The demo's switchable email provider (REQ-585); without it there is no outage route. */
  readonly email?: EmailRelay;
  /** True while the demo waits for a quiet moment to reset its refunded orders (REQ-585). */
  readonly ordersResetting?: () => boolean;
}

/** The api's error shape, so the console reads these like any other api answer (REQ-490). */
const fail = (code: string, message: string) => ({ error: { code, message } });

const tokenHashOf = (header: string | undefined): Buffer | null => {
  const token = header?.startsWith('Bearer ') === true ? header.slice(7) : '';
  return VISITOR_TOKEN.test(token) ? createHash('sha256').update(token).digest() : null;
};

type LastKill = {
  readonly run_id: string;
  readonly worker: string;
  readonly at: string;
};

const shortWorker = (owner: string): string => owner.split(':')[0] ?? '';

/**
 * The chaos demo's visitor routes (REQ-490), behind the demo edge at `/chaos/demo/*`: a trial
 * visitor kills the worker holding its own run, and reads the demo's counters. Kills are counted
 * in this process; the gate still allows one every 30 s across everyone (REQ-491).
 */
export function createVisitorRoutes(opts: VisitorOptions) {
  let kills = 0;
  const lastKills = new Map<string, LastKill>();
  const allow = opts.allow ?? visitorLimiter();
  return async function handle(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
  ): Promise<void> {
    if (!allow(clientOf(req))) {
      send(res, 429, fail('rate_limited', 'Too many requests from this address; wait a minute'), {
        'retry-after': '60',
      });
      return;
    }
    const hash = tokenHashOf(req.headers.authorization);
    let live: boolean;
    try {
      live = hash !== null && (await opts.isVisitor(hash));
    } catch (err) {
      opts.log.error({ err }, 'visitor check failed');
      send(res, 503, fail('unavailable', 'The demo is unavailable right now'));
      return;
    }
    // A lapsed token is told to start again, not that its run is gone.
    if (hash === null || !live) {
      send(res, 401, fail('unauthorized', 'This trial visit has ended; start a new one'));
      return;
    }
    if (req.method === 'GET' && path === '/demo/stats') {
      let counts: LedgerCounts;
      try {
        counts = await opts.ledger();
      } catch (err) {
        opts.log.warn({ err }, 'mock world ledger unreadable');
        send(res, 503, fail('ledger_unavailable', 'The demo counters are unavailable right now'));
        return;
      }
      const down = opts.email?.downUntil();
      const email =
        opts.email === undefined
          ? {}
          : { email_down_until: down == null ? null : new Date(down).toISOString() };
      const resetting =
        opts.ordersResetting === undefined ? {} : { orders_resetting: opts.ordersResetting() };
      let workers: { readonly workers: LeaseHolder[] } | object = {};
      let killStats: object;
      if (opts.gate === undefined) {
        // Said only when there is no switch, so the page can leave its button out (D-1714).
        killStats = { kill_available: false };
      } else {
        try {
          workers = { workers: await opts.leaseHolders() };
        } catch (err) {
          opts.log.warn({ err }, 'worker lease holders unreadable');
        }
        const killed = lastKills.get(hash.toString('hex')) ?? null;
        if (killed === null) {
          killStats = { last_kill: null };
        } else {
          let taken: string | null = null;
          try {
            const owner = await opts.leaseOwnerOf(killed.run_id);
            const current = owner === null ? null : shortWorker(owner);
            taken = current !== null && current !== killed.worker ? current : null;
          } catch (err) {
            opts.log.warn({ err, run_id: killed.run_id }, 'last killed run lease unreadable');
          }
          killStats = { last_kill: { ...killed, taken_over_by: taken } };
        }
      }
      send(
        res,
        200,
        { kills, ...counts, ...email, ...resetting, ...workers, ...killStats },
        { 'cache-control': 'no-store' },
      );
      return;
    }
    if (req.method === 'POST' && path === '/demo/email-outage' && opts.email !== undefined) {
      const started = opts.email.outage();
      if (started.ok) {
        opts.log.warn('a visitor took the demo email provider down');
        send(res, 202, { email_down_until: new Date(started.downUntil).toISOString() });
      } else {
        const seconds = Math.ceil(started.retryAfterMs / 1000);
        send(
          res,
          429,
          fail(
            'too_soon',
            `Email went down less than a minute ago; try again in ${String(seconds)} s`,
          ),
          { 'retry-after': String(seconds) },
        );
      }
      return;
    }
    const match = RUN_PATH.exec(path);
    if (req.method !== 'POST' || match?.[1] === undefined) {
      send(res, 404, fail('not_found', 'No such run among yours'));
      return;
    }
    const runId = match[1];
    const gate = opts.gate;
    if (gate === undefined) {
      send(res, 404, fail('kill_unavailable', 'This demo has no kill switch'));
      return;
    }
    let owner: string | null;
    try {
      if (!(await opts.ownsRun(hash, runId))) {
        // The same answer for another visitor's run and a missing one.
        send(res, 404, fail('not_found', 'No such run among yours'));
        return;
      }
      owner = await opts.leaseOwnerOf(runId);
    } catch (err) {
      opts.log.error({ err, run_id: runId }, 'visitor run check failed');
      send(res, 503, fail('unavailable', 'The demo is unavailable right now'));
      return;
    }
    if (owner === null) {
      send(res, 409, fail('not_leased', 'No worker holds this run right now'));
      return;
    }
    // WORKER_ID defaults to hostname:pid:random, and a container's hostname is its short id.
    const worker = shortWorker(owner);
    const result = await gate.kill(worker);
    const outcome = killOutcome(result);
    if (outcome === 'killed') {
      kills += 1;
      const key = hash.toString('hex');
      lastKills.delete(key);
      lastKills.set(key, { run_id: runId, worker, at: new Date().toISOString() });
      if (lastKills.size > 1000) lastKills.delete(lastKills.keys().next().value ?? '');
      opts.log.warn({ run_id: runId }, 'a visitor killed the worker holding its run');
      send(res, 202, { run_id: runId });
    } else if (outcome === 'too_soon') {
      send(
        res,
        429,
        fail('too_soon', 'A worker was killed less than 30 s ago'),
        result.retryAfter === null ? {} : { 'retry-after': result.retryAfter },
      );
    } else if (outcome === 'not_killable') {
      send(
        res,
        409,
        fail('worker_not_killable', 'The worker holding this run cannot be killed from the demo'),
      );
    } else {
      opts.log.error({ status: result.status, error: result.error }, 'chaos gate refused a kill');
      send(res, 502, fail('gate_failed', 'The kill switch failed'));
    }
  };
}

/** The visitor and its run, checked as the trial api checks them: live token, own run. */
export function visitorQueries(db: Queryable) {
  return {
    async isVisitor(tokenHash: Buffer): Promise<boolean> {
      const { rows } = await db.query(
        'SELECT 1 FROM demo_visitors WHERE token_hash = $1 AND expires_at > now()',
        [tokenHash],
      );
      return rows.length > 0;
    },
    async ownsRun(tokenHash: Buffer, runId: string): Promise<boolean> {
      const { rows } = await db.query(
        `SELECT 1 FROM demo_runs d
           JOIN demo_visitors v ON v.id = d.visitor_id AND v.workspace_id = d.workspace_id
          WHERE v.token_hash = $1 AND v.expires_at > now() AND d.run_id = $2`,
        [tokenHash, runId],
      );
      return rows.length > 0;
    },
  };
}

/**
 * The mock world's ledger counts, read at most once per `maxAgeMs` and only from the last seq
 * seen. Every `rebuildMs` it reads the whole ledger again, because a restarted mock world numbers
 * from 1 and a read from the old seq would miss everything after it.
 */
export function ledgerOverHttp(
  baseUrl: string,
  maxAgeMs = 5_000,
  timeoutMs = 3_000,
  now: () => number = Date.now,
  rebuildMs = 300_000,
): (() => Promise<LedgerCounts>) & {
  carryOver: () => void;
  refresh: () => Promise<LedgerCounts>;
} {
  let tally = ledgerTally();
  // Counts from before a reset the demo made on purpose (REQ-585), kept so the totals only grow.
  let carried: LedgerCounts = { executed: 0, replayed: 0, duplicates: 0 };
  let readAt = Number.NEGATIVE_INFINITY;
  let builtAt = Number.NEGATIVE_INFINITY;
  // One read at a time: callers that arrive during a read share it.
  let inFlight: Promise<LedgerCounts> | null = null;
  const total = (): LedgerCounts => {
    const c = tally.counts();
    return {
      executed: carried.executed + c.executed,
      replayed: carried.replayed + c.replayed,
      duplicates: carried.duplicates + c.duplicates,
    };
  };
  const counts = () => {
    if (now() - readAt < maxAgeMs) return Promise.resolve(total());
    inFlight ??= read().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
  return Object.assign(counts, {
    /** Reads the ledger now, whatever the window, so a reset right after loses nothing. */
    refresh(): Promise<LedgerCounts> {
      readAt = Number.NEGATIVE_INFINITY;
      return counts();
    },
    /** The ledger was just cleared: keep what was counted and count the new one from seq 0. */
    carryOver(): void {
      carried = total();
      tally = ledgerTally();
      builtAt = now();
      readAt = Number.NEGATIVE_INFINITY;
    },
  });
  async function read(): Promise<LedgerCounts> {
    const t = now();
    const started = tally;
    const fresh = t - builtAt >= rebuildMs;
    const since = fresh ? 0 : tally.lastSeq;
    const res = await fetch(`${baseUrl}/admin/ledger?since=${String(since)}`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`mock world ledger answered ${String(res.status)}`);
    const body: unknown = await res.json();
    const entries: unknown =
      typeof body === 'object' && body !== null ? Reflect.get(body, 'entries') : null;
    if (!Array.isArray(entries)) throw new Error('mock world ledger has no entries list');
    // A reset landed during this read: these entries belong to the ledger it cleared.
    if (started !== tally) return total();
    if (fresh) {
      tally = ledgerTally();
      builtAt = t;
    }
    tally.add(entries.filter(isEntry));
    readAt = t;
    return total();
  }
}

/** Sets the mock world's latency once; a reset or restart clears it. */
export async function setMockLatency(
  baseUrl: string,
  latencyMs: number,
  log: Logger,
  timeoutMs = 3_000,
): Promise<void> {
  try {
    const res = await fetch(`${baseUrl}/admin/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ latency_ms: latencyMs }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) log.warn({ status: res.status }, 'mock world refused the demo latency');
  } catch (err) {
    log.warn({ err }, 'mock world latency not set yet');
  }
}

/**
 * Keeps the mock world answering slowly (REQ-490), so a side-effect step holds its lease long
 * enough for a visitor to press Kill worker mid-call. Set again every `everyMs`, since a
 * restarted mock world forgets it.
 */
export function holdMockLatency(
  baseUrl: string,
  latencyMs: number,
  log: Logger,
  everyMs = 60_000,
  timeoutMs = 3_000,
): () => void {
  const apply = () => setMockLatency(baseUrl, latencyMs, log, timeoutMs);
  void apply();
  const timer = setInterval(() => void apply(), everyMs);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}

function isEntry(v: unknown): v is LedgerEntry {
  if (typeof v !== 'object' || v === null) return false;
  const key: unknown = Reflect.get(v, 'idempotency_key');
  return (
    typeof Reflect.get(v, 'action') === 'string' &&
    typeof Reflect.get(v, 'replayed') === 'boolean' &&
    (key === null || typeof key === 'string')
  );
}
