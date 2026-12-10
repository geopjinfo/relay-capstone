import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { guardedDispatcher, oauth2Refresher, oauth2TokenFetcher } from '../../src/compose.js';

describe('the worker token call wiring (REQ-466)', () => {
  it('REQ-466: with the SSRF guard on, a token_url on a private address is blocked before anything is sent', async () => {
    const guard = guardedDispatcher({ ssrf: { enabled: true, allow: [], deny: [] } });
    try {
      const fetchToken = oauth2TokenFetcher(10_000, guard);
      await expect(
        fetchToken(
          { token_url: 'http://127.0.0.1:9/oauth/token', client_id: 'relay' },
          'client-secret',
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: 'destination_blocked', class: 'permanent' });
    } finally {
      await guard?.close();
    }
  });

  it('REQ-466: an allow-listed loopback token_url goes through the guard to the endpoint', async () => {
    const guard = guardedDispatcher({ ssrf: { enabled: true, allow: ['127.0.0.1:9'], deny: [] } });
    try {
      // Port 9 (discard) has no listener: refused is a transport failure, not a block.
      await expect(
        oauth2TokenFetcher(10_000, guard)(
          { token_url: 'http://127.0.0.1:9/oauth/token', client_id: 'relay' },
          'client-secret',
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ class: 'transient' });
    } finally {
      await guard?.close();
    }
  });

  it('REQ-764: the worker guard refuses a denied host even when the same host:port is allowlisted', async () => {
    const guard = guardedDispatcher({
      ssrf: { enabled: true, allow: ['127.0.0.1:9'], deny: ['127.0.0.1'] },
    });
    try {
      await expect(
        oauth2TokenFetcher(10_000, guard)(
          { token_url: 'http://127.0.0.1:9/oauth/token', client_id: 'relay' },
          'client-secret',
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: 'destination_blocked', class: 'permanent' });
    } finally {
      await guard?.close();
    }
  });
});

describe('the worker refresh call wiring (REQ-466 part two)', () => {
  it('REQ-466: only a 400 invalid_grant reads as a refused refresh token; the same error on a 500 stays an upstream failure', async () => {
    const answers = [
      { status: 400, body: '{"error":"invalid_grant"}' },
      { status: 500, body: '{"error":"invalid_grant"}' },
      { status: 400, body: '{"error":"invalid_client"}' },
    ];
    const server = createServer((_req, res) => {
      const next = answers.shift() ?? { status: 500, body: '{}' };
      res.statusCode = next.status;
      res.setHeader('content-type', 'application/json');
      res.end(next.body);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const address: AddressInfo | string | null = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const host = `127.0.0.1:${String(address.port)}`;
    const guard = guardedDispatcher({ ssrf: { enabled: true, allow: [host], deny: [] } });
    try {
      const refresh = oauth2Refresher(10_000, guard);
      const config = { token_url: `http://${host}/oauth/token`, client_id: 'relay' };
      const call = () => refresh(config, 'client-secret', 'rt', new AbortController().signal);
      await expect(call()).resolves.toEqual({ kind: 'invalid_grant' });
      await expect(call()).rejects.toMatchObject({ code: 'upstream_http', status: 500 });
      await expect(call()).rejects.toMatchObject({ code: 'upstream_http', status: 400 });
    } finally {
      await guard?.close();
      await new Promise((r) => server.close(r));
    }
  });
});
