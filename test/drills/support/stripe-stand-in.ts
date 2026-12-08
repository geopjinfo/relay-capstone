import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

// A loopback stand-in for the three Stripe calls the REQ-483 drill makes, so the drill and its
// counting can be checked without a sandbox. It keeps a create's answer per Idempotency-Key the
// way Stripe's docs describe; it proves the drill, never Stripe.
export interface StripeStandIn {
  /** `http://127.0.0.1:<port>`. */
  readonly origin: string;
  /** `127.0.0.1:<port>`, for the worker's SSRF allowlist. */
  readonly hostPort: string;
  /** POSTs to /v1/customers, repeats included. */
  readonly creates: () => number;
  close(): Promise<void>;
}

interface Customer {
  readonly id: string;
  readonly created: number;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export function startStripeStandIn(
  key: string,
  options: { readonly pageSize?: number } = {},
): Promise<StripeStandIn> {
  const customers: Customer[] = [];
  const byKey = new Map<string, Customer>();
  let creates = 0;
  let made = 0;
  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(req.url ?? '/', 'http://stand-in');
    if (req.headers.authorization !== `Bearer ${key}`) {
      send(res, 401, { error: { type: 'invalid_request_error' } });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/customers') {
      creates += 1;
      const idem = req.headers['idempotency-key'];
      const seen = typeof idem === 'string' ? byKey.get(idem) : undefined;
      if (seen !== undefined) {
        res.setHeader('idempotent-replayed', 'true');
        send(res, 200, seen);
        return;
      }
      made += 1;
      // Never reuse an id after a delete, as Stripe never does.
      const customer = { id: `cus_${String(made)}`, created: Math.floor(Date.now() / 1000) };
      customers.push(customer);
      if (typeof idem === 'string') byKey.set(idem, customer);
      send(res, 200, customer);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/customers') {
      const since = Number(url.searchParams.get('created[gte]') ?? '0');
      const limit = Math.min(
        options.pageSize ?? 100,
        Number(url.searchParams.get('limit') ?? '10'),
      );
      const newestFirst = customers.filter((c) => c.created >= since).reverse();
      const after = url.searchParams.get('starting_after');
      const from = after === null ? 0 : newestFirst.findIndex((c) => c.id === after) + 1;
      const page = newestFirst.slice(from, from + limit);
      send(res, 200, { data: page, has_more: from + limit < newestFirst.length });
      return;
    }
    const match = /^\/v1\/customers\/([^/]+)$/.exec(url.pathname);
    if (req.method === 'DELETE' && match !== null) {
      const at = customers.findIndex((c) => c.id === match[1]);
      if (at < 0) {
        send(res, 404, { error: { type: 'invalid_request_error' } });
        return;
      }
      customers.splice(at, 1);
      send(res, 200, { id: match[1], deleted: true });
      return;
    }
    send(res, 404, { error: { type: 'invalid_request_error' } });
  };
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      handle(req, res);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      const hostPort = `127.0.0.1:${String(port)}`;
      resolve({
        origin: `http://${hostPort}`,
        hostPort,
        creates: () => creates,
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
