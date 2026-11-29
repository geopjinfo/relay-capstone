import { createHash, randomBytes } from 'node:crypto';
import { crc32 } from 'node:zlib';
import type { ApiKeyEnv } from '@relay/contract';

/**
 * API key format (REQ-212, D-283): `rly_<env>_<body><check>`.
 *
 * - `env` is `live` or `test`, so a leaked key says where it works and secret scanners can tell
 *   the two apart.
 * - `body` is 30 base62 characters from the CSPRNG, about 178 bits. The first 8 are the stored
 *   display prefix, so the part never stored is 22 characters, about 131 bits.
 * - `check` is the CRC-32 of everything before it, as 6 base62 characters. It lets the api turn
 *   away a typo or a random string without a database read; it is not a security boundary.
 *
 * Only the SHA-256 of the whole key and its first 17 characters (the display prefix) are stored.
 * A fast hash is enough: the unstored part alone has about 131 bits of entropy, so there's nothing to brute force, and a
 * slow KDF on every request would cost latency for no gain.
 */
const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export const API_KEY_BODY_LENGTH = 30;
const CHECK_LENGTH = 6;
/** `rly_live_` or `rly_test_` plus 8 body characters: enough to tell keys apart in a list. */
export const API_KEY_PREFIX_LENGTH = 17;
const KEY = /^rly_(live|test)_([0-9A-Za-z]{30})([0-9A-Za-z]{6})$/;

// 248 = 62 * 4: bytes at or above it are dropped, so every character is equally likely.
const UNBIASED_LIMIT = 248;

function randomBase62(length: number): string {
  let out = '';
  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte >= UNBIASED_LIMIT) continue;
      out += ALPHABET.charAt(byte % 62);
      if (out.length === length) break;
    }
  }
  return out;
}

function base62Fixed(value: number, length: number): string {
  let n = value;
  let out = '';
  for (let i = 0; i < length; i++) {
    out = ALPHABET.charAt(n % 62) + out;
    n = Math.floor(n / 62);
  }
  return out;
}

const checkFor = (head: string): string => base62Fixed(crc32(head), CHECK_LENGTH);

export const sha256 = (key: string): Buffer => createHash('sha256').update(key, 'utf8').digest();

export interface MintedApiKey {
  /** Shown to the caller once, never stored or logged. */
  readonly key: string;
  readonly prefix: string;
  readonly secretSha256: Buffer;
}

export function mintApiKey(env: ApiKeyEnv): MintedApiKey {
  const head = `rly_${env}_${randomBase62(API_KEY_BODY_LENGTH)}`;
  const key = `${head}${checkFor(head)}`;
  return { key, prefix: key.slice(0, API_KEY_PREFIX_LENGTH), secretSha256: sha256(key) };
}

/** True for a string that could be a Relay key: the shape alone, no checksum. */
export const looksLikeApiKey = (value: string): boolean => value.startsWith('rly_');

/**
 * The key's hash when it is well formed for this environment and its checksum holds; null
 * otherwise. A key for the other environment is refused, so a test key never works on live.
 */
export function parseApiKey(value: string, env: ApiKeyEnv): Buffer | null {
  const m = KEY.exec(value);
  if (m === null || m[1] !== env) return null;
  const head = `rly_${env}_${m[2] ?? ''}`;
  if (checkFor(head) !== m[3]) return null;
  return sha256(value);
}

/** `live` for NODE_ENV=production, `test` for everything else. */
export const apiKeyEnvFor = (nodeEnv: string): ApiKeyEnv =>
  nodeEnv === 'production' ? 'live' : 'test';

/** What the platform hook needs from the key store; built by the api key auth service over the api_keys table. */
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
