import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { Logger } from 'pino';

export interface EmailRelayOptions {
  /** The mock world, whose `/email/send` the relay passes requests to. */
  readonly target: URL;
  readonly host: string;
  readonly port: number;
  /** How long one outage keeps the port closed. */
  readonly outageMs: number;
  /** The least time between the starts of two outages, across every visitor. */
  readonly gapMs: number;
  /** A call to the mock world past this fails with 502, so a stuck call can't hold a socket. */
  readonly timeoutMs?: number;
  readonly log: Logger;
  readonly now?: () => number;
}

export type OutageStart =
  | { readonly ok: true; readonly downUntil: number }
  | { readonly ok: false; readonly retryAfterMs: number };

/**
 * The hosted demo's email provider (REQ-585): a relay in front of the mock world's email route
 * that a visitor can take down. While it is down the port is closed, so the worker's connection
 * is refused before anything is sent, which recovery reads as proof of no effect (D-1604).
 * Every answer says `connection: close`, so no kept-alive socket can carry a send through an
 * outage; a call already in flight finishes.
 */
export function emailRelay(opts: EmailRelayOptions) {
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  let server: Server | null = null;
  let lastStart = Number.NEGATIVE_INFINITY;
  let downUntil: number | null = null;
  let reopen: NodeJS.Timeout | null = null;
  let stopped = false;
  // Port 0 picks one on the first listen; every reopen takes that same port again.
  let port = opts.port;

  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    res.shouldKeepAlive = false;
    const path = (req.url ?? '').split('?')[0];
    if (req.method !== 'POST' || path !== '/email/send') {
      req.resume();
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    const headers = { ...req.headers, host: opts.target.host };
    delete headers.connection;
    const upstream = httpRequest(
      {
        host: opts.target.hostname,
        port: opts.target.port,
        method: 'POST',
        path: req.url,
        headers,
        timeout: timeoutMs,
      },
      (answer) => {
        const out = { ...answer.headers };
        delete out.connection;
        delete out['keep-alive'];
        res.writeHead(answer.statusCode ?? 502, out);
        answer.pipe(res);
      },
    );
    upstream.on('timeout', () => upstream.destroy(new Error('mock world timed out')));
    upstream.on('error', (err) => {
      opts.log.warn({ err }, 'email relay could not reach the mock world');
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'upstream_unreachable' }));
    });
    req.pipe(upstream);
  };

  const listen = (): Promise<void> =>
    new Promise((resolve, reject) => {
      const s = createServer(handle);
      s.once('error', reject);
      s.listen(port, opts.host, () => {
        s.off('error', reject);
        const address = s.address();
        if (typeof address === 'object' && address !== null) port = address.port;
        server = s;
        resolve();
      });
    });

  const close = (): void => {
    // Stops taking connections now; calls already accepted finish on their own sockets.
    server?.close();
    server = null;
  };

  return {
    start: listen,
    /** Closes the port for `outageMs`, unless an outage started less than `gapMs` ago. */
    outage(): OutageStart {
      const t = now();
      if (t - lastStart < opts.gapMs) {
        return { ok: false, retryAfterMs: lastStart + opts.gapMs - t };
      }
      lastStart = t;
      downUntil = t + opts.outageMs;
      close();
      reopen = setTimeout(() => {
        reopen = null;
        downUntil = null;
        if (stopped) return;
        listen().catch((err: unknown) => {
          opts.log.error({ err }, 'email relay could not listen again');
        });
      }, opts.outageMs);
      reopen.unref();
      opts.log.warn({ down_until: new Date(downUntil).toISOString() }, 'demo email outage started');
      return { ok: true, downUntil };
    },
    /** When the current outage ends, or null while email is up. */
    downUntil(): number | null {
      return downUntil;
    },
    get port(): number {
      return port;
    },
    stop(): void {
      stopped = true;
      if (reopen !== null) clearTimeout(reopen);
      close();
    },
  };
}

export type EmailRelay = ReturnType<typeof emailRelay>;
