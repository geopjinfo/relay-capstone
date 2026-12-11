import { createServer, type ServerResponse } from 'node:http';
import type { AiRequestEntry } from '@relay/contract';

/** A loopback stand-in for the AI gateway's admin API, serving a fixed request log. */
export interface FakeAiGateway {
  readonly url: string;
  close(): Promise<void>;
}

const send = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
};

/** Answers `GET /admin/requests` with `requests`; any other admin call is the gateway's not_found. */
export async function fakeAiGateway(requests: readonly AiRequestEntry[]): Promise<FakeAiGateway> {
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://gateway').pathname;
      if (req.method === 'GET' && path === '/admin/requests') {
        send(res, 200, { requests, next_cursor: null });
        return;
      }
      send(res, 404, { error: { code: 'not_found', message: 'Not in this fake gateway' } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('fake gateway did not bind');
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}
