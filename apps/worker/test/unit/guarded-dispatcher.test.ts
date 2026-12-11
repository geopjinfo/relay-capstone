import { createServer, type Server } from 'node:http';
import { createOrgEgressDispatcher, HttpSideEffectClient } from '@relay/clients';
import { UpstreamError } from '@relay/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { guardedDispatcher } from '../../src/compose.js';
import { loadWorkerConfig } from '../../src/config.js';
import { inLease, leaseOrg } from '../../src/tenancy/worker-scope.js';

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
    url = `http://127.0.0.1:${String(port)}/x`,
  ): Promise<string> {
    const client = new HttpSideEffectClient({
      timeoutMs: 2_000,
      maxResponseBytes: 1024,
      dispatcher,
    });
    const send = () =>
      client.send({ method: 'GET', url, headers: {} }, signal).then(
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

  it("REQ-719: org_trial reaches mock-github's GitHub port, not the same container's model or controller port, and no other org reaches it", async () => {
    hits = 0;
    // The trial stack's ports, scaled down to this test: `port` stands for mock-github:9213,
    // `model` for the scripted model's 9212 and `controller` for the controller's own 8096.
    const model = port + 1;
    const controller = port + 2;
    const config = loadWorkerConfig({
      ...MULTI,
      RELAY_ORG_AI_BASE_URL: `org_trial=http://trial-chaos:${String(model)}/v1`,
      RELAY_ORG_EGRESS_ALLOW: `org_trial=mock-github:${String(port)}`,
    });
    if (config.orgEgress === null) throw new Error('multi mode keeps the exception');
    // mock-github is an alias of trial-chaos: both names answer with the one container address.
    const guard = createOrgEgressDispatcher({
      guard: {
        allow: config.ssrf.allow,
        deny: config.ssrf.deny,
        resolve: (host) =>
          ['mock-github', 'trial-chaos'].includes(host)
            ? Promise.resolve([{ address: '127.0.0.1', family: 4 }])
            : Promise.reject(new Error(`unexpected lookup of ${host}`)),
      },
      exception: config.orgEgress,
      orgOf: leaseOrg,
    });
    const at = (host: string, p: number) => `http://${host}:${String(p)}/x`;
    try {
      expect(await callAs(guard, 'org_trial', at('mock-github', port))).toBe('ok');
      for (const url of [
        at('mock-github', model),
        at('mock-github', controller),
        at('trial-chaos', port),
      ])
        expect([url, await callAs(guard, 'org_trial', url)]).toEqual([url, 'destination_blocked']);
      expect(await callAs(guard, 'org_other', at('mock-github', port))).toBe('destination_blocked');
      expect(hits).toBe(1);
    } finally {
      await guard.close();
    }
  });
});
