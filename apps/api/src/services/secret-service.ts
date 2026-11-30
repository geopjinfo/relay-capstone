import type {
  AuditRepository,
  SecretRepository,
  SecretSummary,
  SecretVersion,
  UnitOfWork,
  WorkspaceKey,
} from '@relay/db';
import { SecretsUnavailableError, type SecretCipher } from '@relay/engine';
import type { AuditSource } from '../lib/audit-source.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

/** A version as controllers see it; they never import the db package. */
export type SecretVersionView = SecretVersion;
export type SecretSummaryView = SecretSummary;

export interface SecretRepositories {
  readonly secrets: SecretRepository;
  readonly audit: AuditRepository;
}

/** What a write did to the workspace key on the way; ids only, never key material. */
type KeyChange =
  | { readonly change: 'created'; readonly after: { readonly kek_id: string } }
  | {
      readonly change: 'rewrapped';
      readonly before: { readonly kek_id: string };
      readonly after: { readonly kek_id: string };
    };

export interface SecretDetail {
  readonly name: string;
  readonly currentVersion: number | null;
  readonly versions: readonly SecretVersionView[];
}

export interface SecretService {
  /** Stores `value` as the next version of `name`; earlier versions are untouched. */
  put(name: string, value: string, source: AuditSource): Promise<Result<SecretVersionView>>;
  list(): Promise<Result<readonly SecretSummaryView[]>>;
  get(name: string): Promise<Result<SecretDetail>>;
  /** Revoking a revoked version answers with it as it is (`revoked` false). */
  revoke(
    name: string,
    version: number,
    source: AuditSource,
  ): Promise<Result<{ readonly record: SecretVersionView; readonly revoked: boolean }>>;
}

/**
 * Secret management for the api's workspace (REQ-223, D-310). Values are write-only: nothing
 * here returns or logs one. Each write is one transaction that locks the workspace key row, so
 * versions in a workspace are numbered one writer at a time. Wrapping runs inside that
 * transaction; the local cipher is CPU only, and a KMS one must keep the call short.
 */
export function createSecretService(deps: {
  readonly uow: UnitOfWork<SecretRepositories>;
  readonly cipher: SecretCipher;
  readonly workspaceId: string;
}): SecretService {
  const { cipher, workspaceId: ws } = deps;
  const notFound = (name: string) => fail('not_found', `secret ${name} not found`);

  /** The workspace's data key in the clear, made on first use, rewrapped if its KEK is old. */
  async function dataKey(
    secrets: SecretRepository,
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

  return {
    async put(name, value, source) {
      try {
        return await deps.uow.transaction(async ({ secrets, audit }) => {
          const { key, keyChange } = await dataKey(secrets);
          let added: SecretVersionView;
          try {
            const version = await secrets.nextVersion(name);
            const sealed = cipher.seal(key, { workspaceId: ws, name, version }, value);
            added = await secrets.addVersion(name, version, sealed);
          } finally {
            key.fill(0);
          }
          // REQ-215: the name and version, and any key change; the value never.
          await recordAudit(audit, source, {
            area: 'secrets',
            action: 'version_added',
            targetType: 'secret',
            targetId: name,
            summary: {
              version: added.version,
              ...(keyChange === null ? {} : { workspace_key: keyChange }),
            },
          });
          return ok(added);
        });
      } catch (err) {
        if (err instanceof SecretsUnavailableError)
          return fail(
            'secrets_unavailable',
            'the secrets key service is unavailable; try again later',
          );
        throw err;
      }
    },

    list: () => deps.uow.transaction(async ({ secrets }) => ok(await secrets.list())),

    get: (name) =>
      deps.uow.transaction(async ({ secrets }) => {
        const versions = await secrets.versions(name);
        if (versions.length === 0) return notFound(name);
        const active = versions.find((v) => v.status === 'active');
        return ok({ name, currentVersion: active?.version ?? null, versions });
      }),

    revoke: (name, version, source) =>
      deps.uow.transaction(async ({ secrets, audit }) => {
        const outcome = await secrets.revoke(name, version);
        if (outcome === 'not_found')
          return fail('not_found', `secret ${name} has no version ${String(version)}`);
        const record = (await secrets.versions(name)).find((v) => v.version === version);
        if (record === undefined) return notFound(name);
        const revoked = outcome === 'revoked';
        // A repeat revoke changed nothing, so it has nothing to record.
        if (revoked)
          await recordAudit(audit, source, {
            area: 'secrets',
            action: 'version_revoked',
            targetType: 'secret',
            targetId: name,
            summary: { version, before: { status: 'active' }, after: { status: 'revoked' } },
          });
        return ok({ record, revoked });
      }),
  };
}
