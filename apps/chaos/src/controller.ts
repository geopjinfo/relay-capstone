import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Logger } from 'pino';
import { bearerMatches, send } from './http.js';

export interface KillAnswer {
  readonly status: number;
  readonly retryAfter: string | null;
  /** The gate's error code, when it sent one. */
  readonly error?: string | null;
}

export interface GateClient {
  /** The gate's status, Retry-After and error code for one kill. */
  kill(target: string): Promise<KillAnswer>;
}

/**
 * What a gate answer means for the caller. Only the gate's own refusals make a worker
 * unkillable; any other 404, such as a CHAOS_GATE_URL that names the wrong host or path, is the
 * kill switch failing, not the worker.
 */
export function killOutcome(a: KillAnswer): 'killed' | 'too_soon' | 'not_killable' | 'failed' {
  if (a.status === 200) return 'killed';
  if (a.status === 429) return 'too_soon';
  if (a.status === 400 && a.error === 'bad_target') return 'not_killable';
  if (a.status === 404 && a.error === 'not_a_target') return 'not_killable';
  return 'failed';
}

export interface LeaseHolder {
  readonly id: string;
  readonly runs: number;
}

export interface ControllerOptions {
  readonly token: string;
  /** The `lease_owner` of the run's job while it is leased, else null. */
  readonly leaseOwnerOf: (runId: string) => Promise<string | null>;
  /** The kill switch; without one the operator route answers 404 `kill_unavailable`. */
  readonly gate?: GateClient;
  readonly log: Logger;
  /** The trial visitors' routes under `/demo/` (REQ-490), which take a visitor token instead. */
  readonly visitor?: (req: IncomingMessage, res: ServerResponse, path: string) => Promise<void>;
}

/**
 * The demo's kill switch: SIGKILL the worker that holds a run's lease. It has no Docker access
 * of its own; the gate decides whether the container may die and how often (REQ-491).
 */
export function createController(opts: ControllerOptions) {
  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://chaos').pathname;
    try {
      if (req.method === 'GET' && path === '/health') {
        send(res, 200, { ok: true });
        return;
      }
      if (opts.visitor !== undefined && path.startsWith('/demo/')) {
        await opts.visitor(req, res, path);
        return;
      }
      if (!bearerMatches(req.headers.authorization, opts.token)) {
        send(res, 401, { error: 'unauthorized' });
        return;
      }
      const match = /^\/runs\/(run_[0-9a-f-]{36})\/kill-worker$/.exec(path);
      if (req.method !== 'POST' || match?.[1] === undefined) {
        send(res, 404, { error: 'not_found' });
        return;
      }
      const runId = match[1];
      if (opts.gate === undefined) {
        send(res, 404, { error: 'kill_unavailable' });
        return;
      }
      const owner = await opts.leaseOwnerOf(runId);
      if (owner === null) {
        send(res, 409, { error: 'not_leased' });
        return;
      }
      // WORKER_ID defaults to hostname:pid:random, and a container's hostname is its short id.
      const host = owner.split(':')[0] ?? '';
      const result = await opts.gate.kill(host);
      const outcome = killOutcome(result);
      if (outcome === 'killed') {
        opts.log.warn({ run_id: runId }, 'killed the worker holding the lease');
        send(res, 202, { run_id: runId });
      } else if (outcome === 'too_soon') {
        send(
          res,
          429,
          { error: 'too_soon' },
          result.retryAfter === null ? {} : { 'retry-after': result.retryAfter },
        );
      } else if (outcome === 'not_killable') {
        // A worker run outside the demo's labelled containers, or one named by WORKER_ID.
        send(res, 409, { error: 'worker_not_killable' });
      } else {
        opts.log.error({ status: result.status, error: result.error }, 'chaos gate refused a kill');
        send(res, 502, { error: 'gate_failed' });
      }
    } catch (err) {
      opts.log.error({ err }, 'chaos controller call failed');
      send(res, 502, { error: 'gate_failed' });
    }
  };
}

/** The gate over HTTP on the chaos network, with its own bearer token. */
export function gateOverHttp(baseUrl: string, token: string, timeoutMs = 10_000): GateClient {
  return {
    async kill(target) {
      const res = await fetch(`${baseUrl}/kill/${encodeURIComponent(target)}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let error: string | null = null;
      try {
        const body: unknown = JSON.parse(text);
        const code: unknown =
          typeof body === 'object' && body !== null ? Reflect.get(body, 'error') : null;
        if (typeof code === 'string') error = code;
      } catch {
        // Not the gate's JSON (a proxy's error page, say): no code, so the kill counts as failed.
      }
      return { status: res.status, retryAfter: res.headers.get('retry-after'), error };
    },
  };
}

/** Anything with pg's `query`, so the statement can be tested without a database. */
export interface Queryable {
  query(text: string, values: readonly unknown[]): Promise<{ rows: readonly unknown[] }>;
}

/** The run's lease owner, only while its job is leased: a finished run kills nothing. */
export function leaseOwnerQuery(db: Queryable): (runId: string) => Promise<string | null> {
  return async (runId) => {
    const { rows } = await db.query(
      "SELECT lease_owner FROM jobs WHERE run_id = $1 AND state = 'leased'",
      [runId],
    );
    const [row] = rows;
    const owner: unknown =
      typeof row === 'object' && row !== null ? Reflect.get(row, 'lease_owner') : null;
    return typeof owner === 'string' ? owner : null;
  };
}

/** Workers that currently hold leases, grouped by the container id before the first colon. */
export function leaseHoldersQuery(db: Queryable): () => Promise<LeaseHolder[]> {
  return async () => {
    const { rows } = await db.query(
      "SELECT split_part(lease_owner, ':', 1) AS id, count(*)::int AS runs FROM jobs WHERE state = 'leased' GROUP BY 1 ORDER BY 1",
      [],
    );
    const holders: LeaseHolder[] = [];
    for (const row of rows) {
      const id: unknown = typeof row === 'object' && row !== null ? Reflect.get(row, 'id') : null;
      const runs: unknown =
        typeof row === 'object' && row !== null ? Reflect.get(row, 'runs') : null;
      if (typeof id === 'string' && typeof runs === 'number' && Number.isInteger(runs))
        holders.push({ id, runs });
    }
    return holders;
  };
}
