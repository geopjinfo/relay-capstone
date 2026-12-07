import { createSsrfGuardedAgent } from '@relay/clients';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { createConnectionTokenProbe } from '../../../src/wiring.js';

const config = { token_url: 'https://auth.example.test/oauth/token', client_id: 'relay' };

describe('connection check token probe (REQ-466)', () => {
  it('REQ-466: a token call that never reached an answer records the transport code', async () => {
    const guard = createSsrfGuardedAgent({ allow: [] });
    try {
      const probe = createConnectionTokenProbe(guard);
      await expect(
        probe({ ...config, token_url: 'http://127.0.0.1:9/oauth/token' }, 'secret'),
      ).resolves.toEqual({ kind: 'failed', error: 'destination_blocked' });
    } finally {
      await guard.close();
    }
    // Allowed, but nothing listens on the discard port: a lost connection, not a block.
    const open = createSsrfGuardedAgent({ allow: ['127.0.0.1:9'] });
    try {
      await expect(
        createConnectionTokenProbe(open)(
          { ...config, token_url: 'http://127.0.0.1:9/oauth/token' },
          'secret',
        ),
      ).resolves.toEqual({ kind: 'failed', error: 'upstream_network' });
    } finally {
      await open.close();
    }
  });

  it('REQ-466: a non-200 records its status, and an unusable 200 records the error code', async () => {
    const answers = [
      { status: 400, body: '{"error":"bad"}' },
      { status: 200, body: '{"token_type":"bearer"}' },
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
    const { port } = address;
    const guard = createSsrfGuardedAgent({ allow: [`127.0.0.1:${String(port)}`] });
    try {
      const probe = createConnectionTokenProbe(guard);
      const local = { ...config, token_url: `http://127.0.0.1:${String(port)}/oauth/token` };
      await expect(probe(local, 'secret')).resolves.toEqual({ kind: 'failed', error: 'HTTP 400' });
      await expect(probe(local, 'secret')).resolves.toEqual({
        kind: 'failed',
        error: 'upstream_invalid_response',
      });
    } finally {
      await guard.close();
      await new Promise((r) => server.close(r));
    }
  });
});
