import type { PutConnectionRequest } from '@relay/contract';
import type {
  AuditRepository,
  ConnectionRepository,
  ConnectionSummary,
  ConnectionVersion,
  SecretRepository,
  UnitOfWork,
} from '@relay/db';
import { SecretsUnavailableError, type SecretCipher, type SecretRef } from '@relay/engine';
import type { AuditSource } from '../lib/audit-source.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';
import { workspaceDataKey } from './workspace-key.js';

export type ConnectionSummaryView = ConnectionSummary;
export type ConnectionVersionView = ConnectionVersion;

export interface ConnectionRepositories {
  readonly connections: ConnectionRepository;
  /** For the workspace data key only: connections are sealed under the secrets store's key. */
  readonly secrets: SecretRepository;
  readonly audit: AuditRepository;
}

export interface ConnectionDetail {
  readonly summary: ConnectionSummaryView;
  readonly versions: readonly ConnectionVersionView[];
}

export interface ConnectionService {
  /** Stores the next version; credentials are sealed, or kept from the current version. */
  put(
    name: string,
    body: PutConnectionRequest,
    source: AuditSource,
  ): Promise<Result<ConnectionDetail>>;
  list(): Promise<Result<readonly ConnectionSummaryView[]>>;
  get(name: string): Promise<Result<ConnectionDetail>>;
  /** Disabling a disabled connection (or enabling an enabled one) changes and records nothing. */
  setEnabled(
    name: string,
    enabled: boolean,
    source: AuditSource,
  ): Promise<Result<ConnectionDetail>>;
}

/**
 * The sealing context of a version's credentials. The `connection:` prefix can't appear in a
 * secret name, so a connection's ciphertext never opens as a secret, nor a secret as this.
 */
export const connectionSecretRef = (
  workspaceId: string,
  name: string,
  version: number,
): SecretRef => ({ workspaceId, name: `connection:${name}`, version });

/**
 * Connection management for the api's workspace (REQ-460, D-1270). Credentials are write-only:
 * nothing here returns or logs one. A write locks the workspace key row, then the connection
 * row, in one transaction, the same order the secrets store uses.
 */
export function createConnectionService(deps: {
  readonly uow: UnitOfWork<ConnectionRepositories>;
  readonly cipher: SecretCipher;
  readonly workspaceId: string;
}): ConnectionService {
  const { cipher, workspaceId: ws } = deps;
  const notFound = (name: string) => fail('not_found', `connection ${name} not found`);

  /** A put without secrets needs an earlier version of the same type to keep them from. */
  function secretsRequired(
    name: string,
    body: PutConnectionRequest,
    current: ConnectionSummaryView | null,
  ): Result<never> | null {
    if (body.secrets !== undefined || (current !== null && current.type === body.type)) return null;
    return fail(
      'connection_secrets_required',
      current === null
        ? `connection ${name} is new, so its secrets are required`
        : `connection ${name} changes type from ${current.type} to ${body.type}, so its secrets are required`,
    );
  }

  async function detail(
    connections: ConnectionRepository,
    name: string,
  ): Promise<ConnectionDetail | null> {
    const summary = await connections.get(name);
    if (summary === null) return null;
    return { summary, versions: await connections.versions(name) };
  }

  return {
    async put(name, body, source) {
      try {
        return await deps.uow.transaction(async ({ connections, secrets, audit }) => {
          // Checked before the key so a request that can't succeed never waits on the key
          // service; checked again under the lock, as a concurrent write may change the type.
          const missing = secretsRequired(name, body, await connections.get(name));
          if (missing !== null) return missing;
          const { key, keyChange } = await workspaceDataKey(secrets, cipher, ws);
          let added: ConnectionVersionView;
          try {
            const current = await connections.lock(name);
            const version = current === null ? 1 : current.currentVersion + 1;
            const stillMissing = secretsRequired(name, body, current);
            if (stillMissing !== null) return stillMissing;
            let kept: number | null = null;
            if (body.secrets === undefined && current !== null) {
              const versions = await connections.versions(name);
              kept =
                versions.find((v) => v.version === current.currentVersion)?.secretsFrom ?? null;
              if (kept === null)
                throw new Error(
                  `connection ${name} has no version ${String(current.currentVersion)}`,
                );
            }
            added = await connections.addVersion({
              name,
              version,
              type: body.type,
              config: body.config,
              allowedOrigins: body.allowed_origins,
              secrets:
                kept === null
                  ? {
                      kind: 'own',
                      ciphertext: cipher.seal(
                        key,
                        connectionSecretRef(ws, name, version),
                        JSON.stringify(body.secrets),
                      ),
                    }
                  : { kind: 'borrow', from: kept },
            });
          } finally {
            key.fill(0);
          }
          // REQ-215: what changed and where it may go; a credential never.
          await recordAudit(audit, source, {
            area: 'secrets',
            action: 'connection_version_added',
            targetType: 'connection',
            targetId: name,
            summary: {
              version: added.version,
              type: added.type,
              allowed_origins: added.allowedOrigins,
              secrets_changed: added.secretsFrom === added.version,
              ...(keyChange === null ? {} : { workspace_key: keyChange }),
            },
          });
          const after = await detail(connections, name);
          if (after === null) throw new Error(`connection ${name} vanished after its write`);
          return ok(after);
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

    list: () => deps.uow.transaction(async ({ connections }) => ok(await connections.list())),

    get: (name) =>
      deps.uow.transaction(async ({ connections }) => {
        const found = await detail(connections, name);
        return found === null ? notFound(name) : ok(found);
      }),

    setEnabled: (name, enabled, source) =>
      deps.uow.transaction(async ({ connections, audit }) => {
        const current = await connections.lock(name);
        if (current === null) return notFound(name);
        const disabled = current.status === 'disabled';
        if (disabled === !enabled)
          return ok({ summary: current, versions: await connections.versions(name) });
        // Enabling asks for a fresh check: the last result predates the pause.
        const status = enabled ? 'unchecked' : 'disabled';
        await connections.setStatus(name, status);
        await recordAudit(audit, source, {
          area: 'secrets',
          action: enabled ? 'connection_enabled' : 'connection_disabled',
          targetType: 'connection',
          targetId: name,
          summary: { before: { status: current.status }, after: { status } },
        });
        const after = await detail(connections, name);
        if (after === null) throw new Error(`connection ${name} vanished after its write`);
        return ok(after);
      }),
  };
}
