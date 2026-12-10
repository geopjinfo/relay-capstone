import { createServer, type Server } from 'node:http';
import type { LookupAddress } from 'node:dns';
import { UpstreamError } from '@relay/engine';
import type { Dispatcher } from 'undici';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { HttpSideEffectClient } from '../../src/http/side-effect-client.js';
import {
  createOrgEgressDispatcher,
  isMetadataAddress,
  type SsrfGuardOptions,
} from '../../src/http/ssrf-guard.js';

// REQ-719 part two: one org's egress exception on the multi-mode guard. The org named in the
// exception reaches its listed host:port pairs; every other caller gets the guard unchanged.
const signal = new AbortController().signal;
let server: Server;
let port: number;
let hits = 0;
let dispatcher: Dispatcher | undefined;
let current: string | undefined;

beforeAll(async () => {
  server = createServer((_req, res) => {
    hits += 1;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('test server has no port');
  port = address.port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
});

async function closeDispatcher(): Promise<void> {
  await dispatcher?.close();
  dispatcher = undefined;
}

afterEach(async () => {
  hits = 0;
  current = undefined;
  await closeDispatcher();
});

/** A client whose calls run as `current`'s org, as a leased run's would in the worker. */
function client(
  allow: readonly string[],
  guard: Partial<SsrfGuardOptions> = {},
  services: readonly string[] = [],
): HttpSideEffectClient {
  dispatcher = createOrgEgressDispatcher({
    guard: { allow: [], ...guard },
    exception: { orgId: 'org_trial', allow, services },
    orgOf: () => current,
  });
  return new HttpSideEffectClient({ timeoutMs: 2_000, maxResponseBytes: 1024, dispatcher });
}

const call = (c: HttpSideEffectClient, url: string) =>
  c.send({ method: 'POST', url, headers: {}, body: {}, idempotencyKey: 'run_1:1' }, signal);

async function refusal(c: HttpSideEffectClient, url: string): Promise<UpstreamError> {
  const err: unknown = await call(c, url).then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(err instanceof UpstreamError))
    throw new Error(`expected an UpstreamError, got ${String(err)}`);
  return err;
}

// The stack's mock world by name, as compose names it; the stub resolver answers loopback.
const toLoopback = (): Promise<readonly LookupAddress[]> =>
  Promise.resolve([{ address: '127.0.0.1', family: 4 }]);

describe('org egress exception', () => {
  it('REQ-719: the listed org reaches its listed host:port, even with the host on the deny list', async () => {
    const c = client([`mock-world:${String(port)}`], {
      resolve: toLoopback,
      // Multi mode denies MOCK_WORLD_URL's host by name; the exception is what reopens it.
      deny: ['mock-world'],
    });
    current = 'org_trial';
    const res = await call(c, `http://mock-world:${String(port)}/orders/1`);
    expect(res.status).toBe(200);
    expect(hits).toBe(1);
  });

  it('REQ-719: another org, or a call outside any run, is refused destination_blocked', async () => {
    const c = client([`mock-world:${String(port)}`], { resolve: toLoopback, deny: ['mock-world'] });
    for (const org of ['org_other', undefined]) {
      current = org;
      expect(
        await refusal(c, `http://mock-world:${String(port)}/orders/1`),
        String(org),
      ).toMatchObject({ code: 'destination_blocked', class: 'permanent' });
    }
    expect(hits).toBe(0);
  });

  it('REQ-719: a socket the listed org opened is never reused for another org', async () => {
    const c = client([`mock-world:${String(port)}`], { resolve: toLoopback });
    current = 'org_trial';
    await call(c, `http://mock-world:${String(port)}/a`);
    current = 'org_other';
    expect(await refusal(c, `http://mock-world:${String(port)}/b`)).toMatchObject({
      code: 'destination_blocked',
    });
    expect(hits).toBe(1);
  });

  it('REQ-719: the port must match exactly, so the listed host on another port is refused', async () => {
    const c = client([`mock-world:${String(port + 1)}`, `127.0.0.1:${String(port + 1)}`], {
      resolve: toLoopback,
    });
    current = 'org_trial';
    for (const host of ['mock-world', '127.0.0.1']) {
      expect(await refusal(c, `http://${host}:${String(port)}/x`), host).toMatchObject({
        code: 'destination_blocked',
      });
    }
    expect(hits).toBe(0);
  });

  it('REQ-719: a listed name whose DNS answers include a metadata address is still refused', async () => {
    current = 'org_trial';
    for (const answer of [
      '169.254.169.254',
      'fd00:ec2::254',
      '100.100.100.200',
      '::ffff:169.254.169.254',
    ]) {
      const c = client([`mock-world:${String(port)}`], {
        resolve: () =>
          Promise.resolve([
            { address: '127.0.0.1', family: 4 },
            { address: answer, family: answer.includes(':') ? 6 : 4 },
          ]),
      });
      expect(await refusal(c, `http://mock-world:${String(port)}/x`), answer).toMatchObject({
        code: 'destination_blocked',
        class: 'permanent',
      });
      await closeDispatcher();
    }
    expect(hits).toBe(0);
  });

  it('REQ-719: a listed name resolving into a denied network is refused, as is a metadata literal', async () => {
    current = 'org_trial';
    const denied = client([`mock-world:${String(port)}`], {
      resolve: toLoopback,
      deny: ['127.0.0.0/8'],
    });
    expect(await refusal(denied, `http://mock-world:${String(port)}/x`)).toMatchObject({
      code: 'destination_blocked',
    });
    await closeDispatcher();
    const literal = client(['169.254.169.254:80']);
    expect(await refusal(literal, 'http://169.254.169.254/latest/meta-data/')).toMatchObject({
      code: 'destination_blocked',
    });
    expect(hits).toBe(0);
  });

  it('REQ-719: a listed alias or address that is a protected service is refused; the mock still answers', async () => {
    current = 'org_trial';
    const p = String(port);
    // postgres is the stack's database, here on the test server's address and port; db-alias
    // and the literal both land on it.
    const byName = (where: Record<string, string>) => (host: string) =>
      Promise.resolve([{ address: where[host] ?? '203.0.113.9', family: 4 }]);
    const onDb = client(
      [`db-alias:${p}`, `127.0.0.1:${p}`],
      {
        resolve: byName({ postgres: '127.0.0.1', 'db-alias': '127.0.0.1' }),
      },
      [`postgres:${p}`],
    );
    for (const url of [`http://db-alias:${p}/x`, `http://127.0.0.1:${p}/x`]) {
      expect(await refusal(onDb, url), url).toMatchObject({ code: 'destination_blocked' });
    }
    await closeDispatcher();
    // The database elsewhere: the listed mock world is reached as before.
    const apart = client(
      [`mock-world:${p}`],
      {
        resolve: byName({ postgres: '10.0.0.5', 'mock-world': '127.0.0.1' }),
      },
      [`postgres:${p}`],
    );
    expect((await call(apart, `http://mock-world:${p}/x`)).status).toBe(200);
    expect(hits).toBe(1);
  });

  it('REQ-719: the listed org still gets the normal guard for every destination it does not list', async () => {
    const c = client([`mock-world:${String(port)}`], { resolve: toLoopback });
    current = 'org_trial';
    expect(await refusal(c, `http://other.test:${String(port)}/x`)).toMatchObject({
      code: 'destination_blocked',
    });
    expect(await refusal(c, `http://127.0.0.1:${String(port)}/x`)).toMatchObject({
      code: 'destination_blocked',
    });
    expect(hits).toBe(0);
  });

  it('REQ-719: metadata addresses are named in every family and mapped form, and nothing else is', () => {
    for (const a of [
      '169.254.169.254',
      '169.254.170.2',
      'fd00:ec2::254',
      '100.100.100.200',
      '192.0.0.192',
      '::ffff:a9fe:a9fe',
      '64:ff9b::a9fe:a9fe',
      'fe80::1',
    ]) {
      expect(isMetadataAddress(a), a).toBe(true);
    }
    for (const a of ['127.0.0.1', '10.0.0.5', '172.18.0.4', 'fd00::5', '8.8.8.8']) {
      expect(isMetadataAddress(a), a).toBe(false);
    }
  });
});
