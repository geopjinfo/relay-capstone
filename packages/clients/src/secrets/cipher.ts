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

/** The SecretCipher port over a KeyWrapper (REQ-223); a KMS wrapper slots in the same way. */
export function createSecretCipher(keys: KeyWrapper): SecretCipher {
  return {
    currentKekId: keys.currentKekId,
    async newKey(workspaceId) {
      const dataKey = newDataKey();
      try {
        const wrappedKey = await guarded(() => keys.wrap(dataKey, dataKeyAad(workspaceId)));
        return { dataKey, wrapped: { kekId: keys.currentKekId, wrappedKey } };
      } catch (err) {
        dataKey.fill(0);
        throw err;
      }
    },
    unwrap: (workspaceId, wrapped) =>
      guarded(() => keys.unwrap(wrapped.wrappedKey, wrapped.kekId, dataKeyAad(workspaceId))),
    rewrap: (workspaceId, dataKey) =>
      guarded(async () => ({
        kekId: keys.currentKekId,
        wrappedKey: await keys.wrap(dataKey, dataKeyAad(workspaceId)),
      })),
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
}

/** The cipher over KEKs from config: the current one wraps, every one unwraps. */
export function createLocalSecretCipher(
  current: Buffer,
  previous: readonly Buffer[] = [],
): SecretCipher {
  return createSecretCipher(createLocalKeyWrapper(current, previous));
}
