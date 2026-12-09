import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { LookupAddress } from 'node:dns';
import { UpstreamError } from '@relay/engine';
import type { Agent } from 'undici';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { HttpSideEffectClient } from '../../src/http/side-effect-client.js';
import {
  allowKey,
  createSsrfGuardedAgent,
  isBlockedAddress,
  parseDenyEntry,
  type SsrfGuardOptions,
} from '../../src/http/ssrf-guard.js';

const signal = new AbortController().signal;
let server: Server;
let port: number;
const seen: IncomingHttpHeaders[] = [];
let agent: Agent | undefined;

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push(req.headers);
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

afterEach(async () => {
  seen.length = 0;
  await agent?.close();
  agent = undefined;
});

function guarded(opts: Partial<SsrfGuardOptions> = {}): HttpSideEffectClient {
  agent = createSsrfGuardedAgent({ allow: [], ...opts });
  return new HttpSideEffectClient({ timeoutMs: 2_000, maxResponseBytes: 1024, dispatcher: agent });
}

async function refusal(client: HttpSideEffectClient, url: string): Promise<UpstreamError> {
  const err: unknown = await client
    .send({ method: 'POST', url, headers: {}, body: {}, idempotencyKey: 'run_1:2' }, signal)
    .then(
      () => undefined,
      (e: unknown) => e,
    );
  if (!(err instanceof UpstreamError))
    throw new Error(`expected an UpstreamError, got ${String(err)}`);
  return err;
}

describe('isBlockedAddress', () => {
  it('REQ-268: private, loopback, link-local, CGNAT, multicast and reserved IPv4 ranges are blocked', () => {
    for (const ip of [
      '0.0.0.0',
      '10.1.2.3',
      '100.64.0.1',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.0.0.8',
      '192.0.2.1',
      '192.88.99.1',
      '192.168.1.1',
      '198.18.0.1',
      '198.51.100.7',
      '203.0.113.9',
      '224.0.0.251',
      '255.255.255.255',
    ]) {
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
    for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '93.184.216.34']) {
      expect(isBlockedAddress(ip), ip).toBe(false);
    }
  });

  it('REQ-268: IPv6 loopback, ULA, link-local and reserved ranges are blocked, and mapped IPv4 is checked as IPv4', () => {
    for (const ip of [
      '::',
      '::1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'fe80::1%eth0',
      'fec0::1',
      'ff02::1',
      '2001:db8::1',
      '2002:a9fe:a9fe::1',
      '2001::1',
      '100::1',
      '3fff::1',
      '5f00::1',
      '::ffff:127.0.0.1',
      '::ffff:a9fe:a9fe',
      '0:0:0:0:0:ffff:10.0.0.1',
      '64:ff9b::a9fe:a9fe',
      '64:ff9b:1::1',
      '::127.0.0.1',
      'not-an-ip',
    ]) {
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
    for (const ip of [
      '2606:4700:4700::1111',
      '2a00:1450:4001::200e',
      '::ffff:8.8.8.8',
      '64:ff9b::808:808',
    ]) {
      expect(isBlockedAddress(ip), ip).toBe(false);
    }
  });

  it('REQ-268: allowlist keys are lowercase host:port, with the scheme port when the URL has none', () => {
    expect(allowKey('Mock-World', '9210', 'http:')).toBe('mock-world:9210');
    expect(allowKey('[::1]', '', 'https:')).toBe('::1:443');
    // A trailing dot is a different name to the resolver, so it stays a different key.
    expect(allowKey('localhost.', '', 'http:')).toBe('localhost.:80');
  });
});

describe('createSsrfGuardedAgent', () => {
  it('REQ-268: a loopback literal is refused before connecting, as a permanent destination_blocked', async () => {
    const err = await refusal(guarded(), `http://127.0.0.1:${String(port)}/x`);
    expect(err).toMatchObject({ code: 'destination_blocked', class: 'permanent' });
    // The message names the URL's host, never a resolved address.
    expect(err.message).toBe(
      'destination 127.0.0.1 is blocked: it is or resolves to a private, loopback, link-local or reserved address',
    );
    expect(seen).toHaveLength(0);
  });

  it('REQ-268: the cloud metadata address is refused in IPv4 and IPv4-mapped IPv6 form', async () => {
    const client = guarded();
    for (const url of [
      'http://169.254.169.254/latest/meta-data/',
      'http://[::ffff:169.254.169.254]/',
    ]) {
      expect(await refusal(client, url), url).toMatchObject({ code: 'destination_blocked' });
    }
  });

  it('REQ-268: a name that resolves to loopback is refused', async () => {
    const err = await refusal(guarded(), `http://localhost:${String(port)}/x`);
    expect(err).toMatchObject({ code: 'destination_blocked', class: 'permanent' });
    expect(err.message).toContain('destination localhost is blocked');
    expect(seen).toHaveLength(0);
  });

  it('REQ-268: one blocked address among a name’s answers refuses the whole name', async () => {
    const resolve = (): Promise<readonly LookupAddress[]> =>
      Promise.resolve([
        { address: '127.0.0.1', family: 4 },
        { address: '10.0.0.7', family: 4 },
      ]);
    const client = guarded({ resolve, blocked: (a) => a !== '127.0.0.1' });
    const err = await refusal(client, `http://mixed.test:${String(port)}/x`);
    expect(err).toMatchObject({ code: 'destination_blocked' });
    expect(seen).toHaveLength(0);
  });

  it('REQ-268: the socket connects to the address the guard checked, so a second DNS answer is never used', async () => {
    const answers = ['127.0.0.1', '10.0.0.9'];
    let calls = 0;
    const resolve = (): Promise<readonly LookupAddress[]> => {
      const address = answers[Math.min(calls, answers.length - 1)] ?? '';
      calls += 1;
      return Promise.resolve([{ address, family: 4 }]);
    };
    // Only 127.0.0.1 passes here, so the test server is reachable through the real check.
    const client = guarded({ resolve, blocked: (a) => a !== '127.0.0.1' });
    const res = await client.send(
      { method: 'GET', url: `http://rebind.test:${String(port)}/x`, headers: {} },
      signal,
    );
    expect(res.status).toBe(200);
    expect(calls).toBe(1);
    expect(seen[0]?.host).toBe(`rebind.test:${String(port)}`);
  });

  it('REQ-268: an allowlisted host:port connects, and Idempotency-Key is forwarded unchanged', async () => {
    const client = guarded({ allow: [`127.0.0.1:${String(port)}`] });
    const res = await client.send(
      {
        method: 'POST',
        url: `http://127.0.0.1:${String(port)}/orders/ord_1/refund`,
        headers: {},
        body: { amount: 1 },
        idempotencyKey: 'run_7:4',
      },
      signal,
    );
    expect(res).toEqual({ status: 200, body: { ok: true }, replayed: false });
    expect(seen[0]?.['idempotency-key']).toBe('run_7:4');
  });

  it('REQ-268: the allowlist is per port, so the same host on another port is still checked', async () => {
    const err = await refusal(
      guarded({ allow: [`127.0.0.1:${String(port + 1)}`] }),
      `http://127.0.0.1:${String(port)}/x`,
    );
    expect(err).toMatchObject({ code: 'destination_blocked' });
  });

  it('REQ-268: a name that does not resolve stays a transient network error', async () => {
    const resolve = (): Promise<readonly LookupAddress[]> =>
      Promise.reject(
        Object.assign(new Error('getaddrinfo ENOTFOUND nowhere.test'), { code: 'ENOTFOUND' }),
      );
    const err = await refusal(guarded({ resolve }), 'http://nowhere.test/x');
    expect(err).toMatchObject({ code: 'upstream_network', class: 'transient' });
  });

  it('REQ-268: the same server by another name than the allowlisted one is checked', async () => {
    expect(
      await refusal(
        guarded({ allow: [`127.0.0.1:${String(port)}`] }),
        `http://localhost:${String(port)}/x`,
      ),
    ).toMatchObject({
      code: 'destination_blocked',
    });
    // `localhost.` is not the allowlisted `localhost`: it goes through the guard's own lookup,
    // whose answer (loopback here) is checked, so it never takes the unchecked path.
    const toLoopback = guarded({
      allow: [`localhost:${String(port)}`],
      resolve: () => Promise.resolve([{ address: '127.0.0.1', family: 4 }]),
    });
    expect(await refusal(toLoopback, `http://localhost.:${String(port)}/x`)).toMatchObject({
      code: 'destination_blocked',
    });
    expect(seen).toHaveLength(0);
  });

  it('REQ-268: a redirect to a blocked address is never followed', async () => {
    const redirect = createServer((_req, res) => {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
    });
    await new Promise<void>((resolve) => redirect.listen(0, '127.0.0.1', resolve));
    const addr = redirect.address();
    if (addr === null || typeof addr === 'string') throw new Error('redirect server has no port');
    try {
      const client = guarded({ allow: [`127.0.0.1:${String(addr.port)}`] });
      const err = await refusal(client, `http://127.0.0.1:${String(addr.port)}/go`);
      // The 302 itself comes back as a failed status; nothing went to the Location.
      expect(err).toMatchObject({ code: 'upstream_http', status: 302 });
    } finally {
      await new Promise<void>((resolve) => {
        redirect.close(() => {
          resolve();
        });
      });
    }
  });

  it('REQ-268: an https name is resolved by the guard too, once, and refused before any handshake', async () => {
    let calls = 0;
    const resolve = (): Promise<readonly LookupAddress[]> => {
      calls += 1;
      return Promise.resolve([{ address: '127.0.0.1', family: 4 }]);
    };
    const err = await refusal(guarded({ resolve }), `https://evil.test:${String(port)}/x`);
    // Without the guarded lookup on the TLS path, evil.test wouldn't resolve: upstream_network.
    expect(err).toMatchObject({ code: 'destination_blocked', class: 'permanent' });
    expect(calls).toBe(1);
    expect(seen).toHaveLength(0);
  });
});

describe('deny list (multi mode)', () => {
  it('REQ-764: every well-known cloud metadata address is blocked without any configuration', () => {
    // AWS/Azure/GCP v4, AWS IPv6 IMDS, Alibaba, Oracle and the mapped spelling of the v4 one.
    for (const a of [
      '169.254.169.254',
      'fd00:ec2::254',
      '100.100.100.200',
      '192.0.0.192',
      '::ffff:a9fe:a9fe',
    ]) {
      expect(isBlockedAddress(a), a).toBe(true);
    }
  });

  it('REQ-764: a denied host name is refused even when it is also allowlisted', async () => {
    const err = await refusal(
      guarded({ allow: [`localhost:${String(port)}`], deny: ['LOCALHOST'] }),
      `http://localhost:${String(port)}/x`,
    );
    expect(err).toMatchObject({ code: 'destination_blocked', class: 'permanent' });
    expect(seen).toHaveLength(0);
  });

  it('REQ-764: a literal address in a denied network is refused even when allowlisted', async () => {
    const client = guarded({ allow: [`127.0.0.1:${String(port)}`], deny: ['127.0.0.1'] });
    expect(await refusal(client, `http://127.0.0.1:${String(port)}/x`)).toMatchObject({
      code: 'destination_blocked',
    });
    expect(seen).toHaveLength(0);
  });

  it('REQ-764: a denied IPv4 is refused in its mapped and NAT64 IPv6 forms too', async () => {
    const client = guarded({ blocked: () => false, deny: ['127.0.0.1'] });
    for (const host of ['[::ffff:127.0.0.1]', '[64:ff9b::7f00:1]']) {
      expect(await refusal(client, `http://${host}:${String(port)}/x`), host).toMatchObject({
        code: 'destination_blocked',
      });
    }
    expect(seen).toHaveLength(0);
  });

  it('REQ-764: metadata host names are refused before any DNS lookup', async () => {
    let lookups = 0;
    const resolve = (): Promise<readonly LookupAddress[]> => {
      lookups += 1;
      return Promise.resolve([{ address: '8.8.8.8', family: 4 }]);
    };
    const client = guarded({ resolve, deny: ['metadata.google.internal'] });
    const err = await refusal(client, 'http://Metadata.Google.Internal./computeMetadata/v1/');
    expect(err).toMatchObject({ code: 'destination_blocked' });
    expect(lookups).toBe(0);
  });

  it('REQ-764: a public address in a denied network is refused, by literal and by resolved name', async () => {
    const resolve = (): Promise<readonly LookupAddress[]> =>
      Promise.resolve([{ address: '127.0.0.1', family: 4 }]);
    // The deployment's own public address: `blocked` passes it, the deny network does not.
    const client = guarded({ resolve, blocked: () => false, deny: ['127.0.0.0/30'] });
    expect(await refusal(client, `http://127.0.0.1:${String(port)}/x`)).toMatchObject({
      code: 'destination_blocked',
    });
    expect(await refusal(client, `http://self.test:${String(port)}/x`)).toMatchObject({
      code: 'destination_blocked',
    });
    expect(seen).toHaveLength(0);
  });

  it('REQ-764: an address outside the denied networks still connects', async () => {
    const resolve = (): Promise<readonly LookupAddress[]> =>
      Promise.resolve([{ address: '127.0.0.1', family: 4 }]);
    const client = guarded({ resolve, blocked: () => false, deny: ['10.9.0.0/16', 'db'] });
    await client.send(
      {
        method: 'POST',
        url: `http://ok.test:${String(port)}/x`,
        headers: {},
        body: {},
        idempotencyKey: 'run_1:2',
      },
      signal,
    );
    expect(seen).toHaveLength(1);
  });

  it('REQ-764: deny entries parse as a host name, an address or a CIDR, and anything else is refused', () => {
    expect(parseDenyEntry('Postgres')).toEqual({ kind: 'host', host: 'postgres' });
    expect(parseDenyEntry('203.0.113.9')).toEqual({
      kind: 'net',
      net: '203.0.113.9',
      prefix: 32,
      family: 'ipv4',
    });
    expect(parseDenyEntry('[2001:db8::1]')).toEqual({
      kind: 'net',
      net: '2001:db8::1',
      prefix: 128,
      family: 'ipv6',
    });
    expect(parseDenyEntry('2001:db8::/48')).toEqual({
      kind: 'net',
      net: '2001:db8::',
      prefix: 48,
      family: 'ipv6',
    });
    for (const bad of [
      '',
      '10.0.0.0/33',
      'fd00::/129',
      'http://x',
      'a b',
      'host:5432',
      '10.0.0.0/x',
    ]) {
      expect(parseDenyEntry(bad), bad).toBeUndefined();
    }
  });
});
