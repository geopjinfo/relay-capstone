import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * Envelope encryption for the secrets store (REQ-223, D-310). Each workspace has one data key
 * (DEK); a key-encryption key (KEK) wraps it, and only the wrapped form is stored. Values are
 * sealed under the DEK. Everything is AES-256-GCM from node:crypto: a 12-byte random nonce and
 * a 16-byte tag, with additional data that names the row, so a ciphertext copied onto another
 * row (another workspace, name or version) fails to open instead of decrypting there.
 */

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
/** The first byte of every sealed value, so the layout can change without guessing. */
const FORMAT_V1 = 1;
const HEADER_BYTES = 1 + NONCE_BYTES + TAG_BYTES;

/** A sealed value didn't open: wrong key, wrong row, or changed bytes. Never retried as is. */
export class SealOpenError extends Error {
  override readonly name = 'SealOpenError';
}

/** The KEK that wrapped a data key is not configured here, or the wrapper is unreachable. */
export class KeyUnavailableError extends Error {
  override readonly name = 'KeyUnavailableError';
}

function assertKey(key: Buffer, what: string): void {
  if (key.length !== KEY_BYTES) throw new RangeError(`${what} must be ${String(KEY_BYTES)} bytes`);
}

/** A fresh random data key. */
export function newDataKey(): Buffer {
  return randomBytes(KEY_BYTES);
}

/** Encrypts `plaintext` under `key`, bound to `aad`: format byte, nonce, tag, ciphertext. */
export function seal(key: Buffer, plaintext: Buffer, aad: string): Buffer {
  assertKey(key, 'key');
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([Buffer.from([FORMAT_V1]), nonce, cipher.getAuthTag(), body]);
}

/** The inverse of seal; throws SealOpenError on any mismatch. */
export function open(key: Buffer, sealed: Buffer, aad: string): Buffer {
  assertKey(key, 'key');
  if (sealed.length < HEADER_BYTES || sealed[0] !== FORMAT_V1)
    throw new SealOpenError('not a sealed value in a known format');
  const nonce = sealed.subarray(1, 1 + NONCE_BYTES);
  const tag = sealed.subarray(1 + NONCE_BYTES, HEADER_BYTES);
  const decipher = createDecipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(sealed.subarray(HEADER_BYTES)), decipher.final()]);
  } catch {
    // GCM reports only "unable to authenticate"; which input was wrong can't be told apart.
    throw new SealOpenError('the sealed value did not authenticate');
  }
}

/**
 * Wraps and unwraps data keys. The local implementation holds KEKs in memory; a KMS-backed one
 * (AWS KMS, GCP KMS, Vault transit) implements the same three members, and nothing else changes.
 */
export interface KeyWrapper {
  /** The id stored beside each key this wrapper wraps; new wraps always use it. */
  readonly currentKekId: string;
  wrap(dataKey: Buffer, aad: string): Promise<Buffer>;
  /** Throws KeyUnavailableError when `kekId` isn't one this wrapper holds. */
  unwrap(wrapped: Buffer, kekId: string, aad: string): Promise<Buffer>;
  /** Whether `kekId` is one this wrapper can unwrap with. */
  holds?(kekId: string): boolean;
}

/** A KEK's id: the first 16 hex digits of the SHA-256 of a label and the key, never the key. */
export function kekId(kek: Buffer): string {
  return createHash('sha256').update('relay-kek-id:v1:').update(kek).digest('hex').slice(0, 16);
}

/**
 * KEKs from config: the current one wraps, every one unwraps, so a workspace key still wrapped
 * under a previous KEK keeps working until it is rewrapped (RUNBOOK "Secrets KEK rotation").
 */
export function createLocalKeyWrapper(
  current: Buffer,
  previous: readonly Buffer[] = [],
): KeyWrapper {
  assertKey(current, 'the KEK');
  for (const k of previous) assertKey(k, 'a previous KEK');
  const keks = new Map<string, Buffer>();
  for (const k of [current, ...previous]) keks.set(kekId(k), Buffer.from(k));
  const currentKekId = kekId(current);
  return {
    currentKekId,
    holds: (id) => keks.has(id),
    wrap: (dataKey, aad) => {
      assertKey(dataKey, 'a data key');
      return Promise.resolve(seal(current, dataKey, aad));
    },
    unwrap: (wrapped, id, aad) => {
      const kek = keks.get(id);
      if (kek === undefined)
        return Promise.reject(new KeyUnavailableError(`KEK ${id} is not configured`));
      try {
        return Promise.resolve(open(kek, wrapped, aad));
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new SealOpenError(String(err)));
      }
    },
  };
}

/** The additional data for a workspace's data key. */
export const dataKeyAad = (workspaceId: string): string => `relay:dek:v1:${workspaceId}`;

/** The additional data for one secret version. */
export const secretAad = (workspaceId: string, name: string, version: number): string =>
  `relay:secret:v1:${workspaceId}:${name}:${String(version)}`;

/** The additional data for a user's TOTP secret, so a sealed seed opens only on its own row. */
export const totpAad = (userId: string): string => `relay:totp:v1:${userId}`;

/** A small secret sealed straight under a KEK, with that KEK's id (REQ-276). */
export interface SealedUnderKek {
  readonly kekId: string;
  readonly sealed: Buffer;
}

/**
 * Seals short secrets, such as a TOTP seed, directly under the KEK: they are read one at a
 * time at sign-in, so a per-workspace data key would add a lookup and buy nothing. The current
 * KEK seals; every configured one opens, so a rotation keeps sign-in working until a rewrap.
 */
export interface KekSealer {
  readonly currentKekId: string;
  seal(plaintext: Buffer, aad: string): SealedUnderKek;
  /** Throws KeyUnavailableError for an unknown KEK and SealOpenError for bytes that don't open. */
  open(value: SealedUnderKek, aad: string): Buffer;
}

export function createLocalKekSealer(current: Buffer, previous: readonly Buffer[] = []): KekSealer {
  assertKey(current, 'the KEK');
  for (const k of previous) assertKey(k, 'a previous KEK');
  const keks = new Map<string, Buffer>();
  for (const k of [current, ...previous]) keks.set(kekId(k), Buffer.from(k));
  const currentKekId = kekId(current);
  return {
    currentKekId,
    seal: (plaintext, aad) => ({ kekId: currentKekId, sealed: seal(current, plaintext, aad) }),
    open(value, aad) {
      const kek = keks.get(value.kekId);
      if (kek === undefined) throw new KeyUnavailableError(`KEK ${value.kekId} is not configured`);
      return open(kek, value.sealed, aad);
    },
  };
}
