import { RUN_KEY_SEAL_NAME } from '@relay/contract';
import type {
  AiRunKeyRepository,
  AuditRepository,
  RunKeyRecord,
  SecretRepository,
  UnitOfWork,
} from '@relay/db';
import { SecretsUnavailableError, type SecretCipher } from '@relay/engine';
import type { AuditSource } from '../lib/audit-source.js';
import type { GatewayAdmin } from '../adapters/gateway-admin-client.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';
import { workspaceDataKey } from './workspace-key.js';

/** What a caller sees of a run key; the key itself never leaves this service. */
export interface RunKeyView {
  readonly keyId: string;
  readonly generation: number;
  readonly mintedAt: string;
}

export interface AiRunKeyService {
  /** The stored run key's id, generation and time (REQ-416). */
  get(workspaceId: string): Promise<Result<RunKeyView>>;
  /** Mints a new run key at the gateway, seals and stores it, and audits it. */
  mint(workspaceId: string, source: AuditSource): Promise<Result<RunKeyView>>;
}

export interface RunKeyRepositories {
  readonly runKeys: AiRunKeyRepository;
  readonly secrets: Pick<SecretRepository, 'lockKey' | 'createKey' | 'rewrapKey' | 'orgId'>;
  readonly audit: AuditRepository;
}

// The same words as any other internal error, so the reply doesn't say which service failed.
const UNAVAILABLE = 'Internal error';
const SECRETS_DOWN = 'the secrets key service is unavailable; try again later';

/** Past the longest gateway call (AI_GATEWAY_TIMEOUT_MS is at most 60 s), with room. */
export const RUN_KEY_LEASE_SECONDS = 90;

const view = (r: RunKeyRecord): RunKeyView => ({
  keyId: r.keyId,
  generation: r.generation,
  mintedAt: r.mintedAt.toISOString(),
});

/**
 * A workspace's gateway run key (REQ-416 part two, D-1529). A mint holds the row's lease while it
 * calls the gateway with no transaction open, then stores the sealed key fenced on that lease,
 * so two admins minting at once can't leave the store holding the key the gateway replaced.
 */
export function createAiRunKeyService(deps: {
  readonly gateway: Pick<GatewayAdmin, 'mintRunKey'>;
  readonly uow: (workspaceId: string) => UnitOfWork<RunKeyRepositories>;
  readonly cipher: SecretCipher;
  /** Longer than one gateway call with its timeout, so a live mint never loses its lease. */
  readonly leaseSeconds: number;
  readonly newOwner: () => string;
  readonly logger: Logger;
}): AiRunKeyService {
  const log = deps.logger;

  async function release(workspaceId: string, owner: string): Promise<void> {
    try {
      await deps.uow(workspaceId).transaction(async ({ runKeys }) => {
        await runKeys.release(owner);
        return { ok: true as const };
      });
    } catch (err) {
      // The lease runs out on its own; the next mint waits at most that long.
      log.warn({ err, workspace_id: workspaceId }, 'ai run key lease not released');
    }
  }

  async function store(
    workspaceId: string,
    owner: string,
    keyId: string,
    key: string,
    source: AuditSource,
  ): Promise<Result<RunKeyView>> {
    return deps.uow(workspaceId).transaction(async ({ runKeys, secrets, audit }) => {
      const generation = await runKeys.nextGeneration(owner);
      if (generation === null) return fail('internal_error', UNAVAILABLE);
      const { key: dataKey, keyChange } = await workspaceDataKey(secrets, deps.cipher, workspaceId);
      let sealed: Buffer;
      try {
        sealed = deps.cipher.seal(
          dataKey,
          { workspaceId, name: RUN_KEY_SEAL_NAME, version: generation },
          key,
        );
      } finally {
        dataKey.fill(0);
      }
      const stored = await runKeys.store(owner, keyId, sealed, generation);
      if (stored === null) return fail('internal_error', UNAVAILABLE);
      // The key id and generation only; the key never.
      await recordAudit(audit, source, {
        area: 'platform',
        action: 'ai_run_key_minted',
        targetType: 'ai_run_key',
        targetId: keyId,
        summary: {
          generation,
          ...(keyChange === null ? {} : { workspace_key: keyChange }),
        },
      });
      return ok(view(stored));
    });
  }

  return {
    get: (workspaceId) =>
      deps.uow(workspaceId).transaction(async ({ runKeys }) => {
        const record = await runKeys.read();
        return record === null
          ? fail('not_found', 'This workspace has no run key yet')
          : ok(view(record));
      }),

    async mint(workspaceId, source) {
      const owner = deps.newOwner();
      let claimed: Result<boolean>;
      try {
        // Open the workspace key before the gateway call: if the store can't seal, the gateway
        // must not have replaced the key the workers hold. Creating or rewrapping it is left to
        // the store, which audits that change with the mint.
        claimed = await deps.uow(workspaceId).transaction(async ({ runKeys, secrets }) => {
          if (!(await runKeys.claim(owner, deps.leaseSeconds))) return ok(false);
          const existing = await secrets.lockKey();
          if (existing !== null) (await deps.cipher.unwrap(workspaceId, existing)).fill(0);
          else (await deps.cipher.newKey(workspaceId)).dataKey.fill(0);
          return ok(true);
        });
      } catch (err) {
        if (err instanceof SecretsUnavailableError)
          return fail('secrets_unavailable', SECRETS_DOWN);
        throw err;
      }
      if (claimed.ok && !claimed.value) {
        return fail(
          'run_key_mint_in_progress',
          'Another run key mint for this workspace is still running',
        );
      }

      const answer = await deps.gateway.mintRunKey(workspaceId);
      if (answer.kind !== 'ok') {
        await release(workspaceId, owner);
        if (answer.kind === 'taken') {
          return fail(
            'run_key_taken',
            "Another key at the gateway holds this workspace's run key id",
          );
        }
        if (answer.reason === 'status_400') {
          // The gateway refused the request outright, so it minted nothing.
          log.error({ workspace_id: workspaceId }, 'ai run key mint refused');
          return fail('internal_error', UNAVAILABLE);
        }
        // A lost answer may hide a minted key, and then the stored one no longer works.
        log.error(
          { reason: answer.reason, workspace_id: workspaceId },
          'ai run key mint outcome unknown',
        );
        return fail('internal_error', UNAVAILABLE);
      }

      let stored: Result<RunKeyView>;
      try {
        stored = await store(workspaceId, owner, answer.keyId, answer.key, source);
      } catch (err) {
        // Even a secrets outage is a 500 here: the gateway already replaced the key the workers
        // hold, so retrying later is not enough; an admin has to mint again.
        log.error({ err, workspace_id: workspaceId }, 'ai run key minted unstored');
        await release(workspaceId, owner);
        return fail('internal_error', UNAVAILABLE);
      }
      if (!stored.ok) {
        // The lease ran out mid-call: the gateway holds this key, the store doesn't.
        log.error({ workspace_id: workspaceId }, 'ai run key minted unstored');
        await release(workspaceId, owner);
      }
      return stored;
    },
  };
}
