import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  BOT_FRAMEWORK_METADATA_URL,
  createBotFrameworkVerifier,
} from '../../../src/lib/bot-framework-token.js';

const APP = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
const KEYS_URL = 'https://login.botframework.com/v1/.well-known/keys';
const SERVICE = 'https://smba.trafficmanager.net/emea/';
const T0 = Date.UTC(2026, 11, 6, 9, 0, 0);

let teamsKey: CryptoKey;
let otherKey: CryptoKey;
/** A published key: a JWK plus the channels Microsoft endorses it for. */
type BotJwk = JWK & { endorsements: string[] };
let teamsJwk: BotJwk;
let otherJwk: BotJwk;

beforeAll(async () => {
  const a = await generateKeyPair('RS256', { extractable: true });
  const b = await generateKeyPair('RS256', { extractable: true });
  teamsKey = a.privateKey;
  otherKey = b.privateKey;
  teamsJwk = {
    ...(await exportJWK(a.publicKey)),
    kid: 'k-teams',
    endorsements: ['msteams', 'skype'],
  };
  otherJwk = { ...(await exportJWK(b.publicKey)), kid: 'k-web', endorsements: ['webchat'] };
});

function token(
  opts: {
    key?: CryptoKey;
    kid?: string;
    iss?: string;
    aud?: string;
    exp?: number;
    nbf?: number;
    serviceUrl?: string | null;
  } = {},
): Promise<string> {
  const claims = opts.serviceUrl === null ? {} : { serviceUrl: opts.serviceUrl ?? SERVICE };
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: opts.kid ?? 'k-teams' })
    .setIssuer(opts.iss ?? 'https://api.botframework.com')
    .setAudience(opts.aud ?? APP)
    .setNotBefore(opts.nbf ?? T0 / 1_000 - 60)
    .setExpirationTime(opts.exp ?? T0 / 1_000 + 3_600)
    .sign(opts.key ?? teamsKey);
}

function world(initial: () => BotJwk[]) {
  const calls: string[] = [];
  let keys = initial;
  let down = false;
  let jwksUri = KEYS_URL;
  let clock = T0;
  const verifier = createBotFrameworkVerifier({
    appId: APP,
    now: () => clock,
    fetchJson: (url) => {
      calls.push(url);
      if (down) return Promise.reject(new Error('network down'));
      if (url === BOT_FRAMEWORK_METADATA_URL) return Promise.resolve({ jwks_uri: jwksUri });
      if (url === KEYS_URL) return Promise.resolve({ keys: keys() });
      return Promise.reject(new Error(`unexpected ${url}`));
    },
  });
  return {
    verifier,
    calls,
    setKeys: (k: () => BotJwk[]) => {
      keys = k;
    },
    setDown: (d: boolean) => {
      down = d;
    },
    setJwksUri: (u: string) => {
      jwksUri = u;
    },
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('Bot Framework tokens (REQ-462)', () => {
  it('REQ-462: a token signed by an msteams-endorsed key for this bot passes and gives its serviceUrl', async () => {
    const w = world(() => [teamsJwk, otherJwk]);
    expect(await w.verifier.verify(await token())).toEqual({ ok: true, serviceUrl: SERVICE });
    // Keys are cached: a second token fetches nothing.
    await w.verifier.verify(await token());
    expect(w.calls).toEqual([BOT_FRAMEWORK_METADATA_URL, KEYS_URL]);
  });

  it('REQ-462: wrong audience, wrong issuer, expired, not yet valid or no serviceUrl is invalid', async () => {
    const w = world(() => [teamsJwk]);
    const bad = [
      await token({ aud: '11111111-1111-1111-1111-111111111111' }),
      await token({ iss: 'https://evil.example.com' }),
      await token({ exp: T0 / 1_000 - 301 }),
      await token({ nbf: T0 / 1_000 + 301 }),
      await token({ serviceUrl: null }),
      'not.a.token',
    ];
    for (const t of bad)
      expect(await w.verifier.verify(t)).toEqual({ ok: false, reason: 'invalid' });
    // Inside the 5 minutes of skew is still fine.
    expect((await w.verifier.verify(await token({ exp: T0 / 1_000 - 200 }))).ok).toBe(true);
  });

  it('REQ-462: a key not endorsed for msteams, or a signature from another key, is invalid', async () => {
    const w = world(() => [teamsJwk, otherJwk]);
    expect(await w.verifier.verify(await token({ key: otherKey, kid: 'k-web' }))).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(await w.verifier.verify(await token({ key: otherKey, kid: 'k-teams' }))).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('REQ-462: a symmetric token is refused, whatever its key id', async () => {
    const w = world(() => [teamsJwk]);
    const hs = await new SignJWT({ serviceUrl: SERVICE })
      .setProtectedHeader({ alg: 'HS256', kid: 'k-teams' })
      .setIssuer('https://api.botframework.com')
      .setAudience(APP)
      .setExpirationTime(T0 / 1_000 + 3_600)
      .sign(new TextEncoder().encode('x'.repeat(32)));
    expect(await w.verifier.verify(hs)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('REQ-462: an unknown key id reloads the keys once, and not again within 5 minutes', async () => {
    const w = world(() => [otherJwk]);
    expect((await w.verifier.verify(await token({ kid: 'k-web', key: otherKey }))).ok).toBe(false);
    w.setKeys(() => [teamsJwk]);
    // Rotation, later on: the new key id triggers a reload. Right after a load it wouldn't.
    expect((await w.verifier.verify(await token())).ok).toBe(false);
    w.advance(5 * 60_000 + 1);
    expect((await w.verifier.verify(await token())).ok).toBe(true);
    const fetched = w.calls.length;
    await w.verifier.verify(await token({ kid: 'k-junk' }));
    await w.verifier.verify(await token({ kid: 'k-junk2' }));
    expect(w.calls.length).toBe(fetched);
    w.advance(5 * 60_000 + 1);
    await w.verifier.verify(await token({ kid: 'k-junk' }));
    expect(w.calls.length).toBe(fetched + 2);
  });

  it('REQ-462: with no keys loaded and Microsoft unreachable the check is unavailable; a stale set still verifies', async () => {
    const w = world(() => [teamsJwk]);
    w.setDown(true);
    expect(await w.verifier.verify(await token())).toEqual({ ok: false, reason: 'unavailable' });
    w.setDown(false);
    expect((await w.verifier.verify(await token())).ok).toBe(true);
    w.setDown(true);
    w.advance(25 * 60 * 60_000);
    // Past the day's refresh, the failed reload keeps the old set.
    expect((await w.verifier.verify(await token({ exp: (T0 + 26 * 3_600_000) / 1_000 }))).ok).toBe(
      true,
    );
  });

  it('REQ-462: a failed reload is retried at most every 5 minutes, and a set 3 days old stops verifying', async () => {
    const w = world(() => [teamsJwk]);
    expect((await w.verifier.verify(await token())).ok).toBe(true);
    w.setDown(true);
    w.advance(25 * 60 * 60_000);
    const late = (h: number) => token({ exp: (T0 + h * 3_600_000) / 1_000 });
    expect((await w.verifier.verify(await late(26))).ok).toBe(true);
    const tried = w.calls.length;
    await w.verifier.verify(await late(26));
    await w.verifier.verify(await late(26));
    expect(w.calls.length).toBe(tried);
    w.advance(5 * 60_000 + 1);
    await w.verifier.verify(await late(26));
    expect(w.calls.length).toBe(tried + 1);
    w.advance(3 * 24 * 60 * 60_000);
    expect(await w.verifier.verify(await late(100))).toEqual({ ok: false, reason: 'unavailable' });
    w.setDown(false);
    w.advance(5 * 60_000 + 1);
    expect((await w.verifier.verify(await late(100))).ok).toBe(true);
  });

  it('REQ-462: metadata naming a key set off login.botframework.com loads nothing', async () => {
    const w = world(() => [teamsJwk]);
    w.setJwksUri('https://evil.example.com/keys');
    expect(await w.verifier.verify(await token())).toEqual({ ok: false, reason: 'unavailable' });
    expect(w.calls).not.toContain('https://evil.example.com/keys');
  });

  it("REQ-462: an error that isn't jose's escapes verify() as a fault, not as an invalid token", async () => {
    const fault = new TypeError('a bug in our own code');
    const verifier = createBotFrameworkVerifier({
      appId: APP,
      now: () => T0,
      fetchJson: (url) =>
        Promise.resolve(
          url === BOT_FRAMEWORK_METADATA_URL ? { jwks_uri: KEYS_URL } : { keys: [teamsJwk] },
        ),
      onReload: () => {
        throw fault;
      },
    });
    await expect(verifier.verify(await token())).rejects.toBe(fault);
  });
});
