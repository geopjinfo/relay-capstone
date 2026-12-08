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
  /** The tenant whose runs the key starts (REQ-384); absent for an untenanted key. */
  readonly tenant?: string;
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
  /** RELAY_SECRET_BINDINGS (REQ-384); fixed for the key's life. */
  readonly tenant?: string;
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
  /** The key's tenant (REQ-384), in the scope's workspace; null for none or no such key. */
  tenantOf(id: string): Promise<string | null>;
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

/**
 * What the console and the api list. The lookup by secret keeps COLUMNS: its owner function
 * returns those, and authentication never needs the tenant.
 */
const LISTED = [...COLUMNS, 'tenant'] as const;

type KeyRow = Pick<Selectable<ApiKeysTable>, (typeof COLUMNS)[number]> & {
  readonly tenant?: string | null;
};

function toApiKey(row: KeyRow): ApiKeyRecord {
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
    ...(row.tenant == null ? {} : { tenant: row.tenant }),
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
          ...(key.tenant === undefined ? {} : { tenant: key.tenant }),
        })
        .returning(LISTED)
        .executeTakeFirstOrThrow();
      return toApiKey(row);
    },

    async findUsable(secretSha256) {
      // Through the owner's function: the api doesn't know the workspace yet, and RLS would
      // hide every key without it (REQ-219, D-287).
      const res = await sql<KeyRow>`SELECT ${sql.join(COLUMNS.map((c) => sql.ref(c)))}
        FROM relay_api_key_lookup(${secretSha256})`.execute(db);
      const row = res.rows[0];
      return row === undefined ? null : toApiKey(row);
    },

    async list() {
      const rows = await db
        .selectFrom('api_keys')
        .select(LISTED)
        .where('workspace_id', '=', ws)
        .orderBy('created_at', 'desc')
        .orderBy('id')
        .execute();
      return rows.map(toApiKey);
    },

    async get(id) {
      const row = await db
        .selectFrom('api_keys')
        .select(LISTED)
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
      // Any workspace, like the lookup; the function applies the same debounce in SQL.
      const res = await sql<{ touched: boolean }>`
        SELECT relay_api_key_touch(${id}, ${debounceSeconds}::double precision) AS touched`.execute(
        db,
      );
      return res.rows[0]?.touched === true;
    },

    async tenantOf(id) {
      const row = await db
        .selectFrom('api_keys')
        .select('tenant')
        .where('id', '=', id)
        .where('workspace_id', '=', ws)
        .executeTakeFirst();
      return row?.tenant ?? null;
    },
  };
}
