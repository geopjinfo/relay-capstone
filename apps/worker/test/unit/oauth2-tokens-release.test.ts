import type {
  ConnectionGrantRepository,
  ConnectionTokenRepository,
  UnitOfWork,
  WorkerGrant,
} from '@relay/db';
import { createLocalSecretCipher } from '@relay/clients';
import { connectionGrantRef, UpstreamError, type OpenedConnection } from '@relay/engine';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createOAuth2Tokens } from '../../src/services/oauth2-tokens.js';

const WS = 'ws-1';
const connection: OpenedConnection = {
  type: 'oauth2_authorization_code',
  config: { client_id: 'relay', token_url: 'https://idp.example/token' },
  secrets: { client_secret: 'shh' },
};
const dataKey = Buffer.alloc(32, 1);
const cipher = createLocalSecretCipher(Buffer.alloc(32, 9));

function capture() {
  const lines: Record<string, unknown>[] = [];
  const log = pino(
    { level: 'warn' },
    {
      write(chunk: string) {
        lines.push(z.record(z.string(), z.unknown()).parse(JSON.parse(chunk)));
      },
    },
  );
  return { lines, log };
}

const releaseFailure = new Error('connection terminated');
const tokenFailure = new UpstreamError('upstream_http', 'permanent', 'token endpoint said 400');
const rejects = (): Promise<never> => Promise.reject(tokenFailure);

function tokenUow(): UnitOfWork<{ readonly connectionTokens: ConnectionTokenRepository }> {
  const connectionTokens: ConnectionTokenRepository = {
    read: () => Promise.resolve(null),
    claim: () => Promise.resolve(true),
    store: () => Promise.resolve(false),
    release: () => Promise.reject(releaseFailure),
    expire: () => Promise.resolve(false),
  };
  return { transaction: (fn) => fn({ connectionTokens }) };
}

function grantUow(): UnitOfWork<{ readonly connectionGrants: ConnectionGrantRepository }> {
  const refresh = cipher.seal(dataKey, connectionGrantRef(WS, 'crm', 'refresh'), 'refresh-token');
  const grant: WorkerGrant = {
    status: 'granted',
    clientId: 'relay',
    tokenUrl: 'https://idp.example/token',
    freshAccess: null,
    refresh,
    leaseHeld: false,
  };
  const connectionGrants: ConnectionGrantRepository = {
    consent: () => Promise.resolve({ status: 'none' }),
    grant: () => Promise.resolve(),
    disconnect: () => Promise.resolve(false),
    read: () => Promise.resolve(grant),
    claim: () => Promise.resolve({ refresh }),
    store: () => Promise.resolve(false),
    revoke: () => Promise.resolve(false),
    release: () => Promise.reject(releaseFailure),
    expire: () => Promise.resolve(false),
  };
  return { transaction: (fn) => fn({ connectionGrants }) };
}

describe('OAuth2 lease release failures (REQ-466)', () => {
  it('REQ-466: a failed release after a token error is logged and the token error is still the outcome', async () => {
    const { lines, log } = capture();
    const tokens = createOAuth2Tokens({
      uow: tokenUow(),
      cipher,
      fetchToken: rejects,
      owner: 'w1',
      log,
    });
    const out = await tokens.token(WS, 'crm', 3, connection, dataKey, new AbortController().signal);
    expect(out).toMatchObject({
      ok: false,
      result: { kind: 'failed', class: 'permanent', error: { code: 'connection_token_failed' } },
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: 40,
      connection: 'crm',
      workspace_id: WS,
      err: { message: 'connection terminated' },
    });
  });

  it('REQ-466: a failed grant lease release is logged and the refresh error is still the outcome', async () => {
    const { lines, log } = capture();
    const tokens = createOAuth2Tokens({
      uow: tokenUow(),
      cipher,
      fetchToken: rejects,
      owner: 'w1',
      log,
      grants: { uow: grantUow(), refresh: rejects },
    });
    const out = await tokens.grantToken(
      WS,
      'crm',
      connection,
      dataKey,
      new AbortController().signal,
    );
    expect(out).toMatchObject({
      ok: false,
      result: { kind: 'failed', class: 'permanent', error: { code: 'connection_token_failed' } },
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: 40,
      connection: 'crm',
      workspace_id: WS,
      err: { message: 'connection terminated' },
    });
  });
});
