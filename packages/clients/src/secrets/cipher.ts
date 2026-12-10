import { SecretIntegrityError, SecretsUnavailableError, type SecretCipher } from '@relay/engine';
import {
  createLocalKeyWrapper,
  dataKeyAad,
  KeyUnavailableError,
  newDataKey,
  open,
  seal,
  SealOpenError,
  secretAad,
  type KeyWrapper,
} from './envelope.js';
import type { OrgKeks } from './kek-config.js';

// The KEK or the key service is missing: retryable. Bytes that don't authenticate: not.
function mapped(err: unknown): unknown {
  if (err instanceof KeyUnavailableError)
    return new SecretsUnavailableError(err.message, { cause: err });
  if (err instanceof SealOpenError) return new SecretIntegrityError(err.message, { cause: err });
  return err;
}

async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw mapped(err);
  }
}

/**
 * The SecretCipher port over a KeyWrapper (REQ-223); a KMS wrapper slots in the same way. With
 * `orgWrappers`, a workspace of an org listed there has its data key wrapped under that org's
 * own KEK (REQ-763); any wrapper that holds a key's KEK id unwraps it.
 */
export function createSecretCipher(
  keys: KeyWrapper,
  orgWrappers: ReadonlyMap<string, KeyWrapper> = new Map(),
): SecretCipher {
  const wrapperFor = (orgId: string | undefined): KeyWrapper =>
    (orgId === undefined ? undefined : orgWrappers.get(orgId)) ?? keys;
  const byKekId = new Map<string, KeyWrapper>();
  for (const w of [keys, ...orgWrappers.values()]) byKekId.set(w.currentKekId, w);
  const unwrapWith = (kekId: string): KeyWrapper => byKekId.get(kekId) ?? findHolder(kekId);
  // A previous KEK isn't anyone's current id: ask each wrapper, install first, until one holds it.
  const findHolder = (kekId: string): KeyWrapper => {
    for (const w of [keys, ...orgWrappers.values()]) if (w.holds?.(kekId) === true) return w;
    return keys;
  };
  const cipher: SecretCipher = {
    currentKekId: keys.currentKekId,
    async newKey(workspaceId, orgId) {
      const w = wrapperFor(orgId);
      const dataKey = newDataKey();
      try {
        const wrappedKey = await guarded(() => w.wrap(dataKey, dataKeyAad(workspaceId)));
        return { dataKey, wrapped: { kekId: w.currentKekId, wrappedKey } };
      } catch (err) {
        dataKey.fill(0);
        throw err;
      }
    },
    unwrap: (workspaceId, wrapped) =>
      guarded(() =>
        unwrapWith(wrapped.kekId).unwrap(
          wrapped.wrappedKey,
          wrapped.kekId,
          dataKeyAad(workspaceId),
        ),
      ),
    rewrap: (workspaceId, dataKey, orgId) =>
      guarded(async () => {
        const w = wrapperFor(orgId);
        return {
          kekId: w.currentKekId,
          wrappedKey: await w.wrap(dataKey, dataKeyAad(workspaceId)),
        };
      }),
    seal: (dataKey, ref, value) =>
      seal(dataKey, Buffer.from(value, 'utf8'), secretAad(ref.workspaceId, ref.name, ref.version)),
    open(dataKey, ref, sealed) {
      try {
        return open(dataKey, sealed, secretAad(ref.workspaceId, ref.name, ref.version)).toString(
          'utf8',
        );
      } catch (err) {
        throw mapped(err);
      }
    },
  };
  return orgWrappers.size === 0
    ? cipher
    : { ...cipher, kekIdFor: (orgId: string) => wrapperFor(orgId).currentKekId };
}

/**
 * The cipher over KEKs from config: the current one wraps, every one unwraps. `orgKeks` gives
 * the orgs that have their own KEK (REQ-763).
 */
export function createLocalSecretCipher(
  current: Buffer,
  previous: readonly Buffer[] = [],
  orgKeks: OrgKeks = new Map(),
): SecretCipher {
  const orgWrappers = new Map<string, KeyWrapper>();
  for (const [org, k] of orgKeks)
    orgWrappers.set(org, createLocalKeyWrapper(k.current, k.previous));
  return createSecretCipher(createLocalKeyWrapper(current, previous), orgWrappers);
}
