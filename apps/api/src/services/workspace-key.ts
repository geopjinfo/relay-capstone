import type { SecretRepository, WorkspaceKey } from '@relay/db';
import type { SecretCipher } from '@relay/engine';

/** What a write did to the workspace key on the way; ids only, never key material. */
export type KeyChange =
  | { readonly change: 'created'; readonly after: { readonly kek_id: string } }
  | {
      readonly change: 'rewrapped';
      readonly before: { readonly kek_id: string };
      readonly after: { readonly kek_id: string };
    };

/**
 * The workspace's data key in the clear (REQ-223, D-310), made on first use and rewrapped if its
 * KEK is old. Locks the key row, so call it inside the writing transaction; the caller zeroes
 * the key when done. Secrets and webhook signing secrets (REQ-237) share it.
 */
export async function workspaceDataKey(
  secrets: Pick<SecretRepository, 'lockKey' | 'createKey' | 'rewrapKey'>,
  cipher: SecretCipher,
  ws: string,
): Promise<{ readonly key: Buffer; readonly keyChange: KeyChange | null }> {
  const stored = await secrets.lockKey();
  if (stored === null) {
    const made = await cipher.newKey(ws);
    let kept: WorkspaceKey;
    try {
      kept = await secrets.createKey(made.wrapped);
    } catch (err) {
      made.dataKey.fill(0);
      throw err;
    }
    // A concurrent first write won the insert: use its key, not ours.
    if (kept.wrappedKey.equals(made.wrapped.wrappedKey))
      return {
        key: made.dataKey,
        keyChange: { change: 'created', after: { kek_id: kept.kekId } },
      };
    made.dataKey.fill(0);
    return { key: await cipher.unwrap(ws, kept), keyChange: null };
  }
  const key = await cipher.unwrap(ws, stored);
  // A write after a KEK rotation moves this workspace to the current KEK (RUNBOOK).
  if (stored.kekId !== cipher.currentKekId) {
    try {
      await secrets.rewrapKey(await cipher.rewrap(ws, key));
    } catch (err) {
      key.fill(0);
      throw err;
    }
    return {
      key,
      keyChange: {
        change: 'rewrapped',
        before: { kek_id: stored.kekId },
        after: { kek_id: cipher.currentKekId },
      },
    };
  }
  return { key, keyChange: null };
}
