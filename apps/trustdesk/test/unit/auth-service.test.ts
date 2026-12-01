import { describe, expect, it } from 'vitest';
import { TrustdeskError } from '../../src/domain/errors.js';
import { createAuthService } from '../../src/services/auth-service.js';
import type { AuthVerdict, RelayAuth } from '../../src/services/ports.js';

function relay(verdict: AuthVerdict) {
  const calls: string[] = [];
  const port: RelayAuth = {
    check: (token) => {
      calls.push(token);
      return Promise.resolve(verdict);
    },
  };
  return { port, calls };
}

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(err instanceof TrustdeskError)) throw new Error('expected a TrustdeskError');
  return err.code;
};

describe('auth service', () => {
  it('REQ-541: no bearer is a 401 without asking Relay', async () => {
    const r = relay('allowed');
    const auth = createAuthService(r.port, { cacheMs: 0, maxEntries: 10, now: () => 0 });
    for (const h of [undefined, '', 'Bearer ', 'Basic abc', 'Bearer a b'])
      expect(await codeOf(auth.require(h))).toBe('unauthorized');
    expect(r.calls).toEqual([]);
  });

  it("REQ-541: Relay's denial is a 401 and its outage a 503", async () => {
    const opts = { cacheMs: 30_000, maxEntries: 10, now: () => 0 };
    expect(await codeOf(createAuthService(relay('denied').port, opts).require('Bearer x'))).toBe(
      'unauthorized',
    );
    expect(
      await codeOf(createAuthService(relay('unavailable').port, opts).require('Bearer x')),
    ).toBe('auth_unavailable');
  });

  it('REQ-541: trusts an allowed token for the cache time only, then asks again', async () => {
    let now = 0;
    const r = relay('allowed');
    const auth = createAuthService(r.port, { cacheMs: 1_000, maxEntries: 10, now: () => now });
    await auth.require('Bearer tok');
    now = 999;
    await auth.require('Bearer tok');
    expect(r.calls).toEqual(['tok']);
    now = 1_000;
    await auth.require('Bearer tok');
    expect(r.calls).toEqual(['tok', 'tok']);
  });

  it('REQ-541: never caches a denial, and with cache 0 asks every time', async () => {
    const denied = relay('denied');
    const a = createAuthService(denied.port, { cacheMs: 30_000, maxEntries: 10, now: () => 0 });
    await codeOf(a.require('Bearer d'));
    await codeOf(a.require('Bearer d'));
    expect(denied.calls).toHaveLength(2);
    const allowed = relay('allowed');
    const b = createAuthService(allowed.port, { cacheMs: 0, maxEntries: 10, now: () => 0 });
    await b.require('Bearer t');
    await b.require('Bearer t');
    expect(allowed.calls).toHaveLength(2);
  });

  it('REQ-541: keeps at most maxEntries tokens, dropping the oldest', async () => {
    const r = relay('allowed');
    const auth = createAuthService(r.port, { cacheMs: 30_000, maxEntries: 2, now: () => 0 });
    await auth.require('Bearer a');
    await auth.require('Bearer b');
    await auth.require('Bearer c');
    await auth.require('Bearer b');
    await auth.require('Bearer a');
    expect(r.calls).toEqual(['a', 'b', 'c', 'a']);
  });

  it('REQ-541: parallel requests for one new token drop only one cached token', async () => {
    const r = relay('allowed');
    const auth = createAuthService(r.port, { cacheMs: 30_000, maxEntries: 2, now: () => 0 });
    await auth.require('Bearer a');
    await auth.require('Bearer b');
    await Promise.all(Array.from({ length: 5 }, () => auth.require('Bearer c')));
    r.calls.length = 0;
    await auth.require('Bearer b');
    await auth.require('Bearer c');
    expect(r.calls).toEqual([]);
  });

  it("REQ-541: takes the scheme in any case, like Relay's own check", async () => {
    const r = relay('allowed');
    const auth = createAuthService(r.port, { cacheMs: 0, maxEntries: 10, now: () => 0 });
    await auth.require('bearer abc');
    await auth.require('BEARER  abc ');
    expect(r.calls).toEqual(['abc', 'abc']);
  });

  it('REQ-541: parallel requests with one uncached token ask Relay once', async () => {
    let release: (v: AuthVerdict) => void = () => undefined;
    let calls = 0;
    const port: RelayAuth = {
      check: () => {
        calls += 1;
        return new Promise((r) => {
          release = r;
        });
      },
    };
    const auth = createAuthService(port, { cacheMs: 0, maxEntries: 10, now: () => 0 });
    const all = Promise.all(Array.from({ length: 20 }, () => auth.require('Bearer same')));
    release('allowed');
    await all;
    expect(calls).toBe(1);
    const again = auth.require('Bearer same');
    release('allowed');
    await again;
    expect(calls).toBe(2);
  });
});
