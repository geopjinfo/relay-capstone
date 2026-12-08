import { RUN_KEY_SEAL_NAME } from '@relay/contract';
import type { AiRunKeyRepository, SecretReader, UnitOfWork } from '@relay/db';
import {
  SecretIntegrityError,
  SecretsUnavailableError,
  type SecretCipher,
  type StepResult,
} from '@relay/engine';

type Failed = Extract<StepResult, { kind: 'failed' }>;

export type OpenedRunKey =
  { readonly ok: true; readonly apiKey: string } | { readonly ok: false; readonly result: Failed };

/** Opens a workspace's run key for a routed `ai` step (REQ-416 part three, D-1641). */
export interface RunKeyResolver {
  open(workspaceId: string): Promise<OpenedRunKey>;
}

export interface RunKeyReads {
  readonly secretReads: Pick<SecretReader, 'key'>;
  readonly runKeyReads: (workspaceId: string) => Pick<AiRunKeyRepository, 'readSealed'>;
}

const missing = (message: string): OpenedRunKey => ({
  ok: false,
  result: { kind: 'failed', class: 'permanent', error: { code: 'ai_run_key_missing', message } },
});

/**
 * Reads the sealed key and the workspace key in one short transaction, then unwraps and opens
 * with no transaction open. The key lives only in the call it is handed to; nothing here logs.
 *
 * - No key minted, or bytes that don't open: `ai_run_key_missing`, permanent: only a new mint
 *   fixes it.
 * - KEK or key service unreachable: `secret_unavailable`, transient, as for secrets.
 */
export function createRunKeyResolver(deps: {
  readonly uow: UnitOfWork<RunKeyReads>;
  readonly cipher: SecretCipher;
}): RunKeyResolver {
  return {
    async open(workspaceId) {
      const read = await deps.uow.transaction(async ({ secretReads, runKeyReads }) => ({
        ok: true,
        sealed: await runKeyReads(workspaceId).readSealed(),
        key: await secretReads.key(workspaceId),
      }));
      if (read.sealed === null || read.key === null) {
        return missing('the workspace has no run key; an admin mints one');
      }
      let dataKey: Buffer | undefined;
      try {
        dataKey = await deps.cipher.unwrap(workspaceId, read.key);
        const apiKey = deps.cipher.open(
          dataKey,
          { workspaceId, name: RUN_KEY_SEAL_NAME, version: read.sealed.generation },
          read.sealed.ciphertext,
        );
        return { ok: true, apiKey };
      } catch (err) {
        if (err instanceof SecretsUnavailableError) {
          return {
            ok: false,
            result: {
              kind: 'failed',
              class: 'transient',
              error: {
                code: 'secret_unavailable',
                message: 'the workspace key could not be opened to read the run key',
              },
            },
          };
        }
        if (err instanceof SecretIntegrityError) {
          return missing("the workspace's run key does not open; an admin mints a new one");
        }
        throw err;
      } finally {
        dataKey?.fill(0);
      }
    },
  };
}
