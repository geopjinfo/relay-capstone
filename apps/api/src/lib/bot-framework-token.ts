import { errors, jwtVerify, type JWK } from 'jose';
import { z } from 'zod';

/** Microsoft's fixed discovery document for tokens the Bot Connector sends to a bot. */
export const BOT_FRAMEWORK_METADATA_URL =
  'https://login.botframework.com/v1/.well-known/openidconfiguration';
const ISSUER = 'https://api.botframework.com';
const KEYS_HOST = 'login.botframework.com';
/** Microsoft asks bots to refresh the keys at least once a day. */
const KEYS_TTL_MS = 24 * 60 * 60 * 1_000;
/** An unknown key id reloads the keys, but no more often than this, so junk tokens can't hammer. */
const RELOAD_GAP_MS = 5 * 60 * 1_000;
const FETCH_TIMEOUT_MS = 5_000;
/** Past this a stale set stops verifying: a key Microsoft rotated out must not live on forever. */
const MAX_STALE_MS = 3 * KEYS_TTL_MS;
/** Microsoft's stated clock skew. */
const CLOCK_TOLERANCE_S = 300;

const Metadata = z.looseObject({ jwks_uri: z.string().max(2_000) });
const Key = z.looseObject({
  kty: z.literal('RSA'),
  kid: z.string().min(1).max(200),
  n: z.string().min(1).max(4_000),
  e: z.string().min(1).max(20),
  endorsements: z.array(z.string().max(100)).max(1_000).optional(),
});
const KeySet = z.looseObject({ keys: z.array(z.unknown()).max(200) });
const Claims = z.looseObject({ serviceUrl: z.string().min(1).max(1_000) });

export type BotTokenCheck =
  | { readonly ok: true; readonly serviceUrl: string }
  | { readonly ok: false; readonly reason: 'invalid' | 'unavailable' };

export interface BotFrameworkVerifierDeps {
  /** The bot's Entra app id: every token's audience. */
  readonly appId: string;
  /** The channel a key must be endorsed for (Microsoft's rule for every published channel). */
  readonly channelId?: string;
  /** GETs JSON within the signal, with a size cap; the wiring routes it through `exchange`. */
  readonly fetchJson: (url: string, signal: AbortSignal) => Promise<unknown>;
  readonly now?: () => number;
  readonly onReload?: (outcome: 'ok' | 'failed', err?: unknown) => void;
}

export interface BotFrameworkVerifier {
  verify(token: string): Promise<BotTokenCheck>;
}

class KeysUnavailable extends Error {
  override readonly name = 'KeysUnavailable';
}

/**
 * Checks a Bot Framework token as Microsoft's connector-to-bot rules ask (REQ-462, D-1355):
 * RS256 only, a key from the published set that is endorsed for the channel, issuer
 * `https://api.botframework.com`, audience the bot's app id, inside its lifetime with 5 minutes
 * of skew, and a `serviceUrl` claim, which the caller compares with the activity's.
 */
export function createBotFrameworkVerifier(deps: BotFrameworkVerifierDeps): BotFrameworkVerifier {
  const fetchJson = deps.fetchJson;
  const now = deps.now ?? Date.now;
  const channel = deps.channelId ?? 'msteams';
  let cached: { keys: ReadonlyMap<string, z.infer<typeof Key>>; at: number } | null = null;
  let lastReload = Number.NEGATIVE_INFINITY;
  let inFlight: Promise<ReadonlyMap<string, z.infer<typeof Key>>> | null = null;

  async function load(): Promise<ReadonlyMap<string, z.infer<typeof Key>>> {
    const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
    const meta = Metadata.parse(await fetchJson(BOT_FRAMEWORK_METADATA_URL, signal));
    const jwks = new URL(meta.jwks_uri);
    // The metadata names the key set; only Microsoft's own host over https is followed.
    if (jwks.protocol !== 'https:' || jwks.hostname !== KEYS_HOST) {
      throw new Error('the Bot Framework metadata names a key set off its own host');
    }
    const set = KeySet.parse(await fetchJson(jwks.toString(), signal));
    const keys = new Map<string, z.infer<typeof Key>>();
    // Keys of other types are skipped, not fatal: Microsoft may publish more than RSA one day.
    for (const raw of set.keys) {
      const k = Key.safeParse(raw);
      if (k.success) keys.set(k.data.kid, k.data);
    }
    return keys;
  }

  function fresh(
    set: { keys: ReadonlyMap<string, z.infer<typeof Key>>; at: number },
    t: number,
    cause?: unknown,
  ): ReadonlyMap<string, z.infer<typeof Key>> {
    if (t - set.at >= MAX_STALE_MS) {
      throw new KeysUnavailable('the Bot Framework keys are too old to trust', { cause });
    }
    return set.keys;
  }

  async function keys(force: boolean): Promise<ReadonlyMap<string, z.infer<typeof Key>>> {
    const t = now();
    if (cached !== null && !force && t - cached.at < KEYS_TTL_MS) return cached.keys;
    // A failed reload past the TTL is retried at most every gap too, so a hung host slows nothing.
    if (cached !== null && t - lastReload < RELOAD_GAP_MS) return fresh(cached, t);
    inFlight ??= (async () => {
      lastReload = now();
      try {
        const loaded = await load();
        cached = { keys: loaded, at: now() };
        deps.onReload?.('ok');
        return loaded;
      } catch (err) {
        deps.onReload?.('failed', err);
        // A stale set still verifies for a while; with none, nothing can be checked.
        if (cached !== null) return fresh(cached, now(), err);
        throw new KeysUnavailable('the Bot Framework keys could not be loaded', { cause: err });
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  async function keyFor(kid: string | undefined): Promise<JWK> {
    if (kid === undefined) throw new errors.JWKSNoMatchingKey();
    const k = (await keys(false)).get(kid) ?? (await keys(true)).get(kid);
    if (k === undefined) throw new errors.JWKSNoMatchingKey();
    if (k.endorsements?.includes(channel) !== true) throw new errors.JWKSNoMatchingKey();
    return { kty: 'RSA', n: k.n, e: k.e, alg: 'RS256' };
  }

  return {
    async verify(token) {
      try {
        const { payload } = await jwtVerify(token, (header) => keyFor(header.kid), {
          issuer: ISSUER,
          audience: deps.appId,
          algorithms: ['RS256'],
          clockTolerance: CLOCK_TOLERANCE_S,
          requiredClaims: ['exp'],
          currentDate: new Date(now()),
        });
        const claims = Claims.safeParse(payload);
        return claims.success
          ? { ok: true, serviceUrl: claims.data.serviceUrl }
          : { ok: false, reason: 'invalid' };
      } catch (err) {
        if (err instanceof KeysUnavailable) return { ok: false, reason: 'unavailable' };
        // jose's own errors are a token that doesn't check out; anything else is a fault here.
        if (err instanceof errors.JOSEError) return { ok: false, reason: 'invalid' };
        throw err;
      }
    },
  };
}
