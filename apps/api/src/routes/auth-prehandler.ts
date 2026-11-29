import type { FastifyReply, FastifyRequest } from 'fastify';
import { API_KEY_SCOPES, type ApiKeyEnv, type ApiKeyScope } from '@relay/contract';
import { errorBody } from '../controllers/http-result.js';
import { ERROR_STATUS } from '../controllers/error-map.js';
import { looksLikeApiKey, parseApiKey } from '../lib/api-key.js';
import { secretEquals } from '../lib/secret-compare.js';
import { ANY_KEY, scopeFor } from './route-scopes.js';

const BEARER = /^Bearer[ ]+(\S+)[ ]*$/i;

/** Who made a platform request. REQ-213 turns this into roles; until then it is recorded only. */
export type Actor =
  | { readonly kind: 'demo_token' }
  | {
      readonly kind: 'api_key';
      readonly keyId: string;
      readonly workspaceId: string;
      readonly scopes: readonly ApiKeyScope[];
    };

/** What the hook needs from the key store; wiring.ts builds it over the api_keys table. */
export interface ApiKeyVerifier {
  readonly env: ApiKeyEnv;
  /** The workspace every request runs in until REQ-213 resolves it per request (D-282). */
  readonly servedWorkspaceId: string;
  /** The usable key with this hash: not revoked, not expired. */
  find(
    secretSha256: Buffer,
  ): Promise<{ id: string; workspaceId: string; scopes: readonly string[] } | null>;
  /** Records a use; debounced and fire-and-forget, so it never fails or slows a request. */
  touch(keyId: string): void;
}

export interface PlatformAuthOptions {
  /** `RELAY_DEMO_TOKEN`, or null when `RELAY_DEMO_TOKEN_DISABLED` is on. */
  readonly demoToken: string | null;
  /** Present only when `RELAY_API_KEYS` is on, which the graded profile refuses. */
  readonly keys: ApiKeyVerifier | null;
}

const actors = new WeakMap<FastifyRequest, Actor>();

/** The request's actor; set for every request that passed the platform hook. */
export function actorOf(req: FastifyRequest): Actor | undefined {
  return actors.get(req);
}

async function unauthorized(reply: FastifyReply): Promise<void> {
  // Byte for byte the v1 answer (REQ-025), whatever was wrong with the credential.
  await reply
    .code(ERROR_STATUS.unauthorized)
    .header('www-authenticate', 'Bearer')
    .send(errorBody({ code: 'unauthorized', message: 'Missing or invalid bearer token' }));
}

async function forbidden(reply: FastifyReply, message: string): Promise<void> {
  await reply.code(ERROR_STATUS.forbidden).send(errorBody({ code: 'forbidden', message }));
}

// The table's CHECK keeps stored scopes inside the contract set; this narrows the type.
const isKnownScope = (s: string): s is ApiKeyScope => API_KEY_SCOPES.some((k) => k === s);

/**
 * The platform credential check (REQ-025, REQ-212). The demo token is compared first, in
 * constant time, before any key parsing, so the graded path is exactly v1: under graded `keys`
 * is always null and this is the v1 hook. A key is parsed (checksum first, so junk costs no
 * query), looked up by hash, then checked against the route's scope.
 */
export function createPlatformAuth(
  opts: PlatformAuthOptions,
): (req: FastifyRequest, reply: FastifyReply) => Promise<void> {
  const { demoToken, keys } = opts;
  return async (req, reply) => {
    const header = req.headers.authorization;
    const given = typeof header === 'string' ? BEARER.exec(header)?.[1] : undefined;
    if (given === undefined) return unauthorized(reply);
    if (demoToken !== null && secretEquals(given, demoToken)) {
      actors.set(req, { kind: 'demo_token' });
      return;
    }
    if (keys === null || !looksLikeApiKey(given)) return unauthorized(reply);
    const hash = parseApiKey(given, keys.env);
    if (hash === null) return unauthorized(reply);
    const key = await keys.find(hash);
    if (key === null) return unauthorized(reply);

    // From here the caller is a real key holder, so the answer may say what is missing.
    const scopes = key.scopes.filter(isKnownScope);
    // Every later line for this request, the access log included, names the key (never the secret).
    req.log = req.log.child({ api_key_id: key.id });
    keys.touch(key.id);
    if (key.workspaceId !== keys.servedWorkspaceId) {
      return forbidden(reply, "This API key's workspace is not served by this api yet");
    }
    const needed = scopeFor(req.method, req.routeOptions.url);
    if (needed === null) {
      return forbidden(reply, 'API keys can not call this route');
    }
    if (needed !== ANY_KEY && !scopes.includes(needed)) {
      return forbidden(reply, `This API key lacks the ${needed} scope`);
    }
    actors.set(req, { kind: 'api_key', keyId: key.id, workspaceId: key.workspaceId, scopes });
  };
}

/** The v1 hook, kept for callers that only have the demo token. */
export function createRequireToken(
  token: string,
): (req: FastifyRequest, reply: FastifyReply) => Promise<void> {
  return createPlatformAuth({ demoToken: token, keys: null });
}
