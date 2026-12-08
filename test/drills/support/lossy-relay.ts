import { createServer, type IncomingMessage } from 'node:http';

// REQ-592 part two: a loopback relay in front of a vendor (live or stand-in) that loses the
// answer to chosen sends. The send reaches the vendor and lands; the relay waits for the vendor's
// answer, then cuts the worker's connection without replying, so the worker can't tell the send
// landed. GETs and every other request pass through untouched.
const TIMEOUT_MS = 15_000;
// Headers a vendor needs; hop-by-hop ones and the host stay with each leg.
const FORWARDED = [
  'authorization',
  'accept',
  'content-type',
  'user-agent',
  'idempotency-key',
  'x-github-api-version',
];

export interface LossyRelay {
  readonly origin: string;
  readonly hostPort: string;
  /** Loses the answer to the next `count` sends (any method but GET). */
  loseNextAnswers(count: number): void;
  /** Sends whose answer was lost so far. */
  lost(): number;
  close(): Promise<void>;
}

function bodyOf(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}

export function startLossyRelay(target: string): Promise<LossyRelay> {
  let toLose = 0;
  let lostSoFar = 0;
  const server = createServer((req, res) => {
    void (async () => {
      const method = req.method ?? 'GET';
      const body = await bodyOf(req).catch(() => undefined);
      if (body === undefined) {
        req.socket.destroy();
        return;
      }
      const headers: Record<string, string> = {};
      for (const name of FORWARDED) {
        const value = req.headers[name];
        if (typeof value === 'string') headers[name] = value;
      }
      const lose = method !== 'GET' && toLose > 0;
      if (lose) toLose -= 1;
      try {
        const answer = await fetch(`${target}${req.url ?? '/'}`, {
          method,
          headers,
          ...(method === 'GET' || body.length === 0 ? {} : { body: new Uint8Array(body) }),
          // The worker's own client refuses redirects; following one here would hide that.
          redirect: 'manual',
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const text = Buffer.from(await answer.arrayBuffer());
        if (lose) {
          // The vendor acted; the worker sees only a dropped connection.
          lostSoFar += 1;
          req.socket.destroy();
          return;
        }
        const back: Record<string, string> = {
          'content-type': answer.headers.get('content-type') ?? 'application/json',
        };
        for (const name of ['retry-after', 'location']) {
          const value = answer.headers.get(name);
          if (value !== null) back[name] = value;
        }
        res.writeHead(answer.status, back);
        res.end(text);
      } catch {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'relay could not reach the vendor' }));
      }
    })();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      const hostPort = `127.0.0.1:${String(port)}`;
      resolve({
        origin: `http://${hostPort}`,
        hostPort,
        loseNextAnswers(count) {
          toLose = count;
        },
        lost: () => lostSoFar,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => {
              done();
            });
          }),
      });
    });
  });
}
