import { randomUUID } from 'node:crypto';
import { API_KEY_SCOPES, type ApiKeyEnv, type ApiKeyScope } from '@relay/contract';
import type { ApiKeyRecord, ApiKeyRepository, AuditRepository, UnitOfWork } from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import { mintApiKey } from '../lib/api-key.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

/** A stored key as controllers see it; they never import the db package. */
export interface ApiKeyView extends Omit<ApiKeyRecord, 'scopes'> {
  readonly scopes: readonly ApiKeyScope[];
}

// The table's CHECK keeps stored scopes inside the contract set; this narrows the type.
const isScope = (s: string): s is ApiKeyScope => API_KEY_SCOPES.some((k) => k === s);
const toView = (r: ApiKeyRecord): ApiKeyView => ({ ...r, scopes: r.scopes.filter(isScope) });

/**
 * The expiry is checked here on the api's clock but enforced on the database's, so a key must
 * live at least a minute: clock skew can't hand back a key that is already dead.
 */
export const MIN_LIFETIME_MS = 60_000;

export interface ApiKeyRepositories {
  readonly apiKeys: ApiKeyRepository;
  readonly audit: Pick<AuditRepository, 'append'>;
}

export interface NewApiKeyRequest {
  readonly name: string;
  readonly scopes: readonly ApiKeyScope[];
  readonly expiresAt: Date | null;
  /** REQ-384; refused unless RELAY_SECRET_BINDINGS is on. */
  readonly tenant?: string;
}

export interface CreatedKey {
  readonly record: ApiKeyView;
  /** The whole key: returned once, never stored or logged. */
  readonly key: string;
}

export interface ApiKeyService {
  create(req: NewApiKeyRequest, source: AuditSource): Promise<Result<CreatedKey>>;
  list(): Promise<Result<readonly ApiKeyView[]>>;
  get(id: string): Promise<Result<ApiKeyView>>;
  /** Revoking a revoked key is a no-op that answers with the key as it is (`revoked` false). */
  revoke(
    id: string,
    source: AuditSource,
  ): Promise<Result<{ readonly record: ApiKeyView; readonly revoked: boolean }>>;
}

/**
 * Key management for the api's workspace (REQ-212). Each call is one short transaction over the
 * api_keys table and its audit row only, so it takes no lock the engine's jobs-then-runs order
 * (D-067) cares about. The audit summary never holds the key or its hash (REQ-215).
 */
export function createApiKeyService(deps: {
  readonly uow: UnitOfWork<ApiKeyRepositories>;
  readonly env: ApiKeyEnv;
  /** RELAY_SECRET_BINDINGS (REQ-384): a key may carry a tenant. */
  readonly secretBindings?: boolean;
  /** For tests; Date.now otherwise. */
  readonly now?: () => number;
}): ApiKeyService {
  const now = deps.now ?? Date.now;
  const notFound = (id: string) => fail('not_found', `API key ${id} not found`);
  return {
    async create(req, source) {
      if (req.expiresAt !== null && req.expiresAt.getTime() < now() + MIN_LIFETIME_MS) {
        const message = 'must be at least a minute in the future';
        return fail('invalid_request', `body.expires_at: ${message}`, [
          { code: 'invalid_request', path: 'body.expires_at', message },
        ]);
      }
      if (req.tenant !== undefined && deps.secretBindings !== true) {
        const message = 'needs RELAY_SECRET_BINDINGS on';
        return fail('invalid_request', `body.tenant: ${message}`, [
          { code: 'invalid_request', path: 'body.tenant', message },
        ]);
      }
      const minted = mintApiKey(deps.env);
      return deps.uow.transaction(async ({ apiKeys, audit }) => {
        const record = await apiKeys.create({
          id: `key_${randomUUID()}`,
          name: req.name,
          prefix: minted.prefix,
          secretSha256: minted.secretSha256,
          scopes: req.scopes,
          // The demo token holder has no user id.
          createdByUserId: source.actorType === 'user' ? source.actorId : null,
          expiresAt: req.expiresAt,
          ...(req.tenant === undefined ? {} : { tenant: req.tenant }),
        });
        await recordAudit(audit, source, {
          area: 'api_keys',
          action: 'created',
          targetType: 'api_key',
          targetId: record.id,
          summary: {
            after: {
              name: record.name,
              scopes: record.scopes,
              expires_at: record.expiresAt?.toISOString() ?? null,
              ...(record.tenant === undefined ? {} : { tenant: record.tenant }),
            },
          },
        });
        return ok({ record: toView(record), key: minted.key });
      });
    },
    list: () => deps.uow.transaction(async ({ apiKeys }) => ok((await apiKeys.list()).map(toView))),
    get: (id) =>
      deps.uow.transaction(async ({ apiKeys }) => {
        const record = await apiKeys.get(id);
        return record === null ? notFound(id) : ok(toView(record));
      }),
    revoke: (id, source) =>
      deps.uow.transaction(async ({ apiKeys, audit }) => {
        const outcome = await apiKeys.revoke(id);
        if (outcome === 'not_found') return notFound(id);
        const record = await apiKeys.get(id);
        if (record === null) return notFound(id);
        // Revoking a revoked key changes nothing, so it isn't an action to record.
        if (outcome === 'revoked') {
          await recordAudit(audit, source, {
            area: 'api_keys',
            action: 'revoked',
            targetType: 'api_key',
            targetId: id,
            summary: { name: record.name },
          });
        }
        return ok({ record: toView(record), revoked: outcome === 'revoked' });
      }),
  };
}
