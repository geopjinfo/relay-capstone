import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Logger } from 'pino';
import { bearerMatches, send } from './http.js';

export interface GateClient {
  /** The gate's status and Retry-After for one kill. */
  kill(target: string): Promise<{ status: number; retryAfter: string | null }>;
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
      if (result.status === 200) {
        opts.log.warn({ run_id: runId }, 'killed the worker holding the lease');
        send(res, 202, { run_id: runId });
      } else if (result.status === 429) {
        send(
          res,
          429,
          { error: 'too_soon' },
          result.retryAfter === null ? {} : { 'retry-after': result.retryAfter },
        );
      } else if (result.status === 400 || result.status === 404) {
        // A worker run outside the demo's labelled containers, or one named by WORKER_ID.
        send(res, 409, { error: 'worker_not_killable' });
      } else {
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
      await res.arrayBuffer();
      return { status: res.status, retryAfter: res.headers.get('retry-after') };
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
