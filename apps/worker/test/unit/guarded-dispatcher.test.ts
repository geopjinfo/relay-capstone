import { createServer, type Server } from 'node:http';
import { HttpSideEffectClient } from '@relay/clients';
import { UpstreamError } from '@relay/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { guardedDispatcher } from '../../src/compose.js';
import { loadWorkerConfig } from '../../src/config.js';
import { inLease } from '../../src/tenancy/worker-scope.js';

const BASE = {
  DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
  AI_MODEL: 'alpha-small',
  AI_API_KEY: 'mock-key',
};

describe('guardedDispatcher', () => {
  it('REQ-268: graded keeps undici’s default dispatcher; production gets the guard', async () => {
    expect(guardedDispatcher(loadWorkerConfig(BASE))).toBeNull();
    const guard = guardedDispatcher(loadWorkerConfig({ ...BASE, RELAY_PROFILE: 'production' }));
    expect(guard).not.toBeNull();
    await guard?.close();
  });
});

describe('guardedDispatcher with an org egress exception (REQ-719 part two)', () => {
  let server: Server;
  let port: number;
  let hits = 0;

  beforeAll(async () => {
    server = createServer((_req, res) => {
      hits += 1;
      res.setHeader('content-type', 'application/json');
      res.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    port = address.port;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  });

  const MULTI = {
    ...BASE,
    DATABASE_URL: 'postgres://relay:relay@db.internal:5432/relay',
    RELAY_PROFILE: 'production',
    RELAY_TENANCY: 'multi',
    RELAY_EMAIL_TRANSPORT: 'smtp',
    RELAY_SMTP_URL: 'smtps://relay@mail.example.com',
    RELAY_EMAIL_FROM: 'Relay <relay@example.com>',
    // The default metrics bind is 127.0.0.1, which multi mode protects.
    METRICS_HOST: '0.0.0.0',
  };

  /** One call as `orgId`'s leased run would make it; the error code when refused. */
  async function callAs(
    dispatcher: NonNullable<ReturnType<typeof guardedDispatcher>>,
    orgId: string | undefined,
  ): Promise<string> {
    const client = new HttpSideEffectClient({
      timeoutMs: 2_000,
      maxResponseBytes: 1024,
      dispatcher,
    });
    const send = () =>
      client
        .send({ method: 'GET', url: `http://127.0.0.1:${String(port)}/x`, headers: {} }, signal)
        .then(
          () => 'ok',
          (err: unknown) => (err instanceof UpstreamError ? err.code : String(err)),
        );
    return orgId === undefined ? send() : inLease({ workspaceId: 'ws_x', orgId }, send);
  }
  const signal = new AbortController().signal;

  it("REQ-719: the listed org's runs reach its host:port; other orgs and calls outside a run are blocked", async () => {
    const guard = guardedDispatcher(
      loadWorkerConfig({ ...MULTI, RELAY_ORG_EGRESS_ALLOW: `org_trial=127.0.0.1:${String(port)}` }),
    );
    if (guard === null) throw new Error('multi mode builds a guard');
    try {
      expect(await callAs(guard, 'org_trial')).toBe('ok');
      expect(await callAs(guard, 'org_other')).toBe('destination_blocked');
      expect(await callAs(guard, undefined)).toBe('destination_blocked');
      expect(hits).toBe(1);
    } finally {
      await guard.close();
    }
  });

  it('REQ-719: single mode and multi mode without the variable keep the plain guard for every org', async () => {
    hits = 0;
    for (const env of [{ ...BASE, RELAY_PROFILE: 'production' }, MULTI]) {
      const guard = guardedDispatcher(loadWorkerConfig(env));
      if (guard === null) throw new Error('production builds a guard');
      try {
        expect(await callAs(guard, 'org_trial')).toBe('destination_blocked');
      } finally {
        await guard.close();
      }
    }
    expect(hits).toBe(0);
  });
});
