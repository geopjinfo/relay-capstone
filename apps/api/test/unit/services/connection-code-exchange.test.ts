import { createSsrfGuardedAgent } from '@relay/clients';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { createConnectionCodeExchange } from '../../../src/wiring.js';

const config = { token_url: 'https://auth.example.test/oauth/token', client_id: 'relay' };
const grant = {
  code: 'c0de',
  redirectUri: 'https://relay.example.test/connections/oauth/callback',
  codeVerifier: 'v'.repeat(43),
};

describe('consent code exchange (REQ-466 part two)', () => {
  it('REQ-466: a token URL the SSRF guard refuses is never called and records destination_blocked', async () => {
    const guard = createSsrfGuardedAgent({ allow: [] });
    try {
      await expect(
        createConnectionCodeExchange(guard)(
          { ...config, token_url: 'http://127.0.0.1:9/oauth/token' },
          'secret',
          grant,
        ),
      ).resolves.toEqual({ kind: 'failed', error: 'destination_blocked' });
    } finally {
      await guard.close();
    }
  });

  it('REQ-466: an allowed endpoint gets the code and verifier, and its tokens or status come back', async () => {
    const bodies: string[] = [];
    const answers = [
      {
        status: 200,
        body: '{"access_token":"at","token_type":"Bearer","expires_in":3600,"refresh_token":"rt"}',
      },
      { status: 400, body: '{"error":"invalid_grant"}' },
    ];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        bodies.push(body);
        const next = answers.shift() ?? { status: 500, body: '{}' };
        res.statusCode = next.status;
        res.setHeader('content-type', 'application/json');
        res.end(next.body);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const address: AddressInfo | string | null = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const host = `127.0.0.1:${String(address.port)}`;
    const guard = createSsrfGuardedAgent({ allow: [host] });
    try {
      const exchange = createConnectionCodeExchange(guard);
      const local = { ...config, token_url: `http://${host}/oauth/token` };
      await expect(exchange(local, 'secret', grant)).resolves.toEqual({
        kind: 'tokens',
        accessToken: 'at',
        expiresInSeconds: 3_600,
        refreshToken: 'rt',
      });
      await expect(exchange(local, 'secret', grant)).resolves.toEqual({
        kind: 'failed',
        error: 'HTTP 400',
      });
      const sent = new URLSearchParams(bodies[0]);
      expect(sent.get('grant_type')).toBe('authorization_code');
      expect(sent.get('code')).toBe('c0de');
      expect(sent.get('code_verifier')).toBe(grant.codeVerifier);
      expect(sent.get('redirect_uri')).toBe(grant.redirectUri);
    } finally {
      await guard.close();
      await new Promise((r) => server.close(r));
    }
  });
});
