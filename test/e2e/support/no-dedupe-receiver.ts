import { createServer } from 'node:http';

// A receiver that ignores Idempotency-Key, as most webhooks and chat APIs do (REQ-483): every
// POST to /orders acts. The key is kept only so a drill can show what was sent.
export interface ReceivedEffect {
  readonly id: string;
  readonly key: string | undefined;
}

export interface NoDedupeReceiver {
  /** `host:port`, for the worker's SSRF allowlist. */
  readonly hostPort: string;
  readonly url: string;
  readonly effects: ReceivedEffect[];
  close(): Promise<void>;
}

export function startNoDedupeReceiver(): Promise<NoDedupeReceiver> {
  const effects: ReceivedEffect[] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== '/orders') {
        res.writeHead(404).end();
        return;
      }
      const key = req.headers['idempotency-key'];
      const effect = {
        id: `ord_${String(effects.length + 1)}`,
        key: typeof key === 'string' ? key : undefined,
      };
      effects.push(effect);
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: effect.id }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      const hostPort = `127.0.0.1:${String(port)}`;
      resolve({
        hostPort,
        url: `http://${hostPort}/orders`,
        effects,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => {
              done();
            });
          }),
      });
    });
  });
}
