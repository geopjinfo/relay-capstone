import { SecretsUnavailableError, type SecretCipher } from '@relay/engine';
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

function unavailable(err: unknown): unknown {
  return err instanceof KeyUnavailableError || err instanceof SealOpenError
    ? new SecretsUnavailableError(err.message, { cause: err })
    : err;
}

/** The SecretCipher port over a KeyWrapper (REQ-223); a KMS wrapper slots in the same way. */
export function createSecretCipher(keys: KeyWrapper): SecretCipher {
  return {
    currentKekId: keys.currentKekId,
    async newKey(workspaceId) {
      const dataKey = newDataKey();
      const wrappedKey = await keys.wrap(dataKey, dataKeyAad(workspaceId));
      return { dataKey, wrapped: { kekId: keys.currentKekId, wrappedKey } };
    },
    async unwrap(workspaceId, wrapped) {
      try {
        return await keys.unwrap(wrapped.wrappedKey, wrapped.kekId, dataKeyAad(workspaceId));
      } catch (err) {
        throw unavailable(err);
      }
    },
    async rewrap(workspaceId, dataKey) {
      return {
        kekId: keys.currentKekId,
        wrappedKey: await keys.wrap(dataKey, dataKeyAad(workspaceId)),
      };
    },
    seal: (dataKey, ref, value) =>
      seal(dataKey, Buffer.from(value, 'utf8'), secretAad(ref.workspaceId, ref.name, ref.version)),
    open(dataKey, ref, sealed) {
      try {
        return open(dataKey, sealed, secretAad(ref.workspaceId, ref.name, ref.version)).toString(
          'utf8',
        );
      } catch (err) {
        throw unavailable(err);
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
