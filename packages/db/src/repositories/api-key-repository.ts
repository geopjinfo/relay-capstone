import { sql, type Kysely, type Selectable } from 'kysely';
import type { ApiKeysTable, Database } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

export interface ApiKeyRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly prefix: string;
  readonly scopes: readonly string[];
  readonly createdByUserId: string | null;
  readonly createdAt: Date;
  readonly expiresAt: Date | null;
  readonly revokedAt: Date | null;
  readonly lastUsedAt: Date | null;
}

export interface NewApiKey {
  readonly id: string;
  readonly name: string;
  readonly prefix: string;
  /** SHA-256 of the whole secret; the secret itself is never stored. */
  readonly secretSha256: Buffer;
  readonly scopes: readonly string[];
  readonly createdByUserId: string | null;
  readonly expiresAt: Date | null;
}

export type RevokeOutcome = 'revoked' | 'already_revoked' | 'not_found';

export interface ApiKeyRepository {
  /** A new key in the scope's workspace. */
  create(key: NewApiKey): Promise<ApiKeyRecord>;
  /**
   * The key with this secret hash if it can be used now: not revoked and not expired, by the
   * database clock. Any workspace: the key itself says which workspace the caller acts in.
   */
  findUsable(secretSha256: Buffer): Promise<ApiKeyRecord | null>;
  /** The scope's keys, newest first, revoked ones included. */
  list(): Promise<readonly ApiKeyRecord[]>;
  get(id: string): Promise<ApiKeyRecord | null>;
  /** Sets `revoked_at` once; a revoked key stays listed. */
  revoke(id: string): Promise<RevokeOutcome>;
  /** Records a use, at most once per `debounceSeconds` per key. True when it wrote. */
  touch(id: string, debounceSeconds: number): Promise<boolean>;
}

const COLUMNS = [
  'id',
  'workspace_id',
  'name',
  'prefix',
  'scopes',
  'created_by_user_id',
  'created_at',
  'expires_at',
  'revoked_at',
  'last_used_at',
] as const;

function toApiKey(row: Pick<Selectable<ApiKeysTable>, (typeof COLUMNS)[number]>): ApiKeyRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    name: row.name,
    prefix: row.prefix,
    scopes: row.scopes,
    createdByUserId: row.created_by_user_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    lastUsedAt: row.last_used_at,
  };
}

/** Key management is a workspace's own business, so creating, listing and revoking need a scope. */
export function createApiKeyRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope,
): ApiKeyRepository {
  const ws = scope.workspaceId;
  return {
    async create(key) {
      const row = await db
        .insertInto('api_keys')
        .values({
          id: key.id,
          workspace_id: ws,
          name: key.name,
          prefix: key.prefix,
          secret_sha256: key.secretSha256,
          // A repeated scope adds nothing, so it is stored once.
          scopes: [...new Set(key.scopes)],
          created_by_user_id: key.createdByUserId,
          expires_at: key.expiresAt,
        })
        .returning(COLUMNS)
        .executeTakeFirstOrThrow();
      return toApiKey(row);
    },

    async findUsable(secretSha256) {
      const row = await db
        .selectFrom('api_keys')
        .select(COLUMNS)
        .where('secret_sha256', '=', secretSha256)
        .where('revoked_at', 'is', null)
        .where((eb) =>
          eb.or([eb('expires_at', 'is', null), eb('expires_at', '>', sql<Date>`now()`)]),
        )
        .executeTakeFirst();
      return row === undefined ? null : toApiKey(row);
    },

    async list() {
      const rows = await db
        .selectFrom('api_keys')
        .select(COLUMNS)
        .where('workspace_id', '=', ws)
        .orderBy('created_at', 'desc')
        .orderBy('id')
        .execute();
      return rows.map(toApiKey);
    },

    async get(id) {
      const row = await db
        .selectFrom('api_keys')
        .select(COLUMNS)
        .where('id', '=', id)
        .where('workspace_id', '=', ws)
        .executeTakeFirst();
      return row === undefined ? null : toApiKey(row);
    },

    async revoke(id) {
      const res = await db
        .updateTable('api_keys')
        .set({ revoked_at: sql<Date>`now()` })
        .where('id', '=', id)
        .where('workspace_id', '=', ws)
        .where('revoked_at', 'is', null)
        .executeTakeFirst();
      if (Number(res.numUpdatedRows) === 1) return 'revoked';
      const found = await db
        .selectFrom('api_keys')
        .select('id')
        .where('id', '=', id)
        .where('workspace_id', '=', ws)
        .executeTakeFirst();
      return found === undefined ? 'not_found' : 'already_revoked';
    },

    async touch(id, debounceSeconds) {
      const res = await db
        .updateTable('api_keys')
        .set({ last_used_at: sql<Date>`now()` })
        .where('id', '=', id)
        .where((eb) =>
          eb.or([
            eb('last_used_at', 'is', null),
            eb('last_used_at', '<', sql<Date>`now() - make_interval(secs => ${debounceSeconds})`),
          ]),
        )
        .executeTakeFirst();
      return Number(res.numUpdatedRows) === 1;
    },
  };
}
