import { sql, type Kysely } from 'kysely';
import type {
  ConnectionIdempotencyColumn,
  ConnectionStatusColumn,
  ConnectionTypeColumn,
  Database,
} from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

export type ConnectionType = ConnectionTypeColumn;
export type ConnectionStatus = ConnectionStatusColumn;
export type ConnectionIdempotency = ConnectionIdempotencyColumn;

export interface ConnectionSummary {
  readonly name: string;
  readonly type: ConnectionType;
  readonly status: ConnectionStatus;
  readonly currentVersion: number;
  /** The current version's origins. */
  readonly allowedOrigins: readonly string[];
  /** The current version's declared idempotency support (REQ-480). */
  readonly idempotency: ConnectionIdempotency;
  readonly lastCheckedAt: Date | null;
  readonly lastError: string | null;
  readonly updatedAt: Date;
}

/** A version's metadata; its sealed credentials never leave the repository through the api. */
export interface ConnectionVersion {
  readonly version: number;
  readonly type: ConnectionType;
  readonly config: Readonly<Record<string, string>>;
  readonly allowedOrigins: readonly string[];
  readonly idempotency: ConnectionIdempotency;
  readonly secretsFrom: number;
  readonly createdAt: Date;
}

export interface NewConnectionVersion {
  readonly name: string;
  readonly version: number;
  readonly type: ConnectionType;
  readonly config: Readonly<Record<string, string>>;
  readonly allowedOrigins: readonly string[];
  /** Omitted stores `unknown`, the column default. */
  readonly idempotency?: ConnectionIdempotency;
  /** Sealed credentials, or the earlier version whose credentials this one uses. */
  readonly secrets:
    | { readonly kind: 'own'; readonly ciphertext: Buffer }
    | { readonly kind: 'borrow'; readonly from: number };
}

/**
 * A workspace's connections as the api manages them (REQ-460). Writers lock the workspace key row
 * first (through SecretRepository), then the connection row, so versions are numbered one writer
 * at a time and the lock order is the same for every writer.
 */
export interface ConnectionRepository {
  /** The connection's row, locked until the transaction ends; null when there is none. */
  lock(name: string): Promise<ConnectionSummary | null>;
  /** Adds the version and points the connection at it, creating the connection on version 1. */
  addVersion(v: NewConnectionVersion): Promise<ConnectionVersion>;
  setStatus(name: string, status: ConnectionStatus): Promise<void>;
  /** Every connection, by name. */
  list(): Promise<readonly ConnectionSummary[]>;
  get(name: string): Promise<ConnectionSummary | null>;
  /** Every version, newest first; empty when there is no such connection. */
  versions(name: string): Promise<readonly ConnectionVersion[]>;
  /** The current version of each named connection that isn't disabled; others are missing. */
  currentVersions(names: readonly string[]): Promise<ReadonlyMap<string, number>>;
  /** The current version with its sealed credentials, for a live check; null when there is none. */
  current(name: string): Promise<(PinnedConnection & { readonly version: number }) | null>;
  /**
   * Records a check of `version`: `ok`, or `failing` with why. Nothing changes when the connection
   * moved to another version or was disabled meanwhile; the time recorded, or null then.
   */
  recordCheck(name: string, version: number, error: string | null): Promise<Date | null>;
  /**
   * Published workflows whose serving definition names the connection in an `http_request`
   * header, by id, at most `limit`.
   */
  usedBy(
    name: string,
    limit: number,
  ): Promise<readonly { id: string; name: string; version: number | null }[]>;
}

interface VersionRow {
  version: number;
  type: ConnectionType;
  config: Record<string, string>;
  allowed_origins: string[];
  idempotency: ConnectionIdempotency;
  secrets_from: number;
  created_at: Date;
}

const toVersion = (r: VersionRow): ConnectionVersion => ({
  version: r.version,
  type: r.type,
  config: r.config,
  allowedOrigins: r.allowed_origins,
  idempotency: r.idempotency,
  secretsFrom: r.secrets_from,
  createdAt: r.created_at,
});

export function createConnectionRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope,
): ConnectionRepository {
  const ws = scope.workspaceId;

  const summaries = () =>
    db
      .selectFrom('connections as c')
      .innerJoin('connection_versions as v', (j) =>
        j
          .onRef('v.workspace_id', '=', 'c.workspace_id')
          .onRef('v.name', '=', 'c.name')
          .onRef('v.version', '=', 'c.current_version'),
      )
      .select([
        'c.name',
        'c.type',
        'c.status',
        'c.current_version',
        'v.allowed_origins',
        'v.idempotency',
        'c.last_checked_at',
        'c.last_error',
        'c.updated_at',
      ])
      .where('c.workspace_id', '=', ws);

  type SummaryRow = Awaited<ReturnType<ReturnType<typeof summaries>['execute']>>[number];
  const toSummary = (r: SummaryRow): ConnectionSummary => ({
    name: r.name,
    type: r.type,
    status: r.status,
    currentVersion: r.current_version,
    allowedOrigins: r.allowed_origins,
    idempotency: r.idempotency,
    lastCheckedAt: r.last_checked_at,
    lastError: r.last_error,
    updatedAt: r.updated_at,
  });

  async function get(name: string): Promise<ConnectionSummary | null> {
    const row = await summaries().where('c.name', '=', name).executeTakeFirst();
    return row === undefined ? null : toSummary(row);
  }

  return {
    async lock(name) {
      const locked = await db
        .selectFrom('connections')
        .select('name')
        .where('workspace_id', '=', ws)
        .where('name', '=', name)
        .forUpdate()
        .executeTakeFirst();
      return locked === undefined ? null : get(name);
    },

    async addVersion(v) {
      if (v.version === 1) {
        await db
          .insertInto('connections')
          .values({ workspace_id: ws, name: v.name, type: v.type, current_version: 1 })
          .execute();
      }
      const row = await db
        .insertInto('connection_versions')
        .values({
          workspace_id: ws,
          name: v.name,
          version: v.version,
          type: v.type,
          config: JSON.stringify(v.config),
          allowed_origins: [...v.allowedOrigins],
          ...(v.idempotency === undefined ? {} : { idempotency: v.idempotency }),
          secrets_from: v.secrets.kind === 'own' ? v.version : v.secrets.from,
          ciphertext: v.secrets.kind === 'own' ? v.secrets.ciphertext : null,
        })
        .returning([
          'version',
          'type',
          'config',
          'allowed_origins',
          'idempotency',
          'secrets_from',
          'created_at',
        ])
        .executeTakeFirstOrThrow();
      if (v.version > 1) {
        // A new version is a new grant to check: the last check spoke for the old one.
        await db
          .updateTable('connections')
          .set({
            type: v.type,
            current_version: v.version,
            status: sql<ConnectionStatus>`CASE WHEN status = 'disabled' THEN 'disabled' ELSE 'unchecked' END`,
            last_checked_at: null,
            last_error: null,
            updated_at: sql<Date>`now()`,
          })
          .where('workspace_id', '=', ws)
          .where('name', '=', v.name)
          .execute();
      }
      return toVersion(row);
    },

    async setStatus(name, status) {
      await db
        .updateTable('connections')
        .set({ status, updated_at: sql<Date>`now()` })
        .where('workspace_id', '=', ws)
        .where('name', '=', name)
        .execute();
    },

    async list() {
      return (await summaries().orderBy('c.name').execute()).map(toSummary);
    },

    get,

    async currentVersions(names) {
      if (names.length === 0) return new Map();
      const rows = await db
        .selectFrom('connections')
        .select(['name', 'current_version'])
        .where('workspace_id', '=', ws)
        .where('name', 'in', [...names])
        .where('status', '<>', 'disabled')
        .execute();
      return new Map(rows.map((r) => [r.name, r.current_version]));
    },

    async current(name) {
      const summary = await get(name);
      if (summary === null) return null;
      const pinned = await createConnectionReader(db).version(ws, name, summary.currentVersion);
      return pinned === null ? null : { ...pinned, version: summary.currentVersion };
    },

    async recordCheck(name, version, error) {
      const row = await db
        .updateTable('connections')
        .set({
          status: error === null ? 'ok' : 'failing',
          last_checked_at: sql<Date>`now()`,
          last_error: error,
        })
        .where('workspace_id', '=', ws)
        .where('name', '=', name)
        .where('current_version', '=', version)
        .where('status', '<>', 'disabled')
        .returning('last_checked_at')
        .executeTakeFirst();
      return row?.last_checked_at ?? null;
    },

    async usedBy(name, limit) {
      // A published workflow always has its serving version row. Only what publish accepts as a
      // reference counts: an http_request header value that is exactly {"$connection": name}.
      const rows = await sql<{ id: string; name: string; version: number | null }>`
        SELECT w.id, w.name, w.published_version AS version
          FROM workflows w
          JOIN workflow_versions v
            ON v.workspace_id = w.workspace_id AND v.workflow_id = w.id
           AND v.version = w.published_version
         WHERE w.workspace_id = ${ws}
           AND w.status = 'published'
           AND EXISTS (
                 SELECT 1
                   FROM jsonb_array_elements(
                          CASE WHEN jsonb_typeof(v.definition -> 'nodes') = 'array'
                               THEN v.definition -> 'nodes' ELSE '[]'::jsonb END) AS n(node)
                  CROSS JOIN LATERAL jsonb_each(
                          CASE WHEN jsonb_typeof(n.node #> '{params,headers}') = 'object'
                               THEN n.node #> '{params,headers}' ELSE '{}'::jsonb END) AS h(key, value)
                  WHERE n.node ->> 'type' = 'http_request'
                    AND h.value = jsonb_build_object('$connection', ${name}::text))
         ORDER BY w.id
         LIMIT ${limit}`.execute(db);
      return rows.rows;
    },

    async versions(name) {
      const rows = await db
        .selectFrom('connection_versions')
        .select([
          'version',
          'type',
          'config',
          'allowed_origins',
          'secrets_from',
          'idempotency',
          'created_at',
        ])
        .where('workspace_id', '=', ws)
        .where('name', '=', name)
        .orderBy('version', 'desc')
        .execute();
      return rows.map(toVersion);
    },
  };
}

/** A pinned version as the worker reads it at step time, with the credentials it uses. */
export interface PinnedConnection {
  /** The connection's status now, not when it was pinned: disabling stops every use at once. */
  readonly status: ConnectionStatus;
  readonly type: ConnectionType;
  readonly config: Readonly<Record<string, string>>;
  readonly allowedOrigins: readonly string[];
  /** The version that sealed the credentials, which the ciphertext is bound to. */
  readonly sealedVersion: number;
  readonly ciphertext: Buffer;
}

/**
 * The worker's read of connections (REQ-460 part two). It runs as `relay_worker`, which may only
 * select, by the run's own workspace id; the api's scoped repository never serves it.
 */
export interface ConnectionReader {
  /** One pinned version; null when the version or its sealing version isn't stored. */
  version(workspaceId: string, name: string, version: number): Promise<PinnedConnection | null>;
}

export function createConnectionReader(db: Kysely<Database>): ConnectionReader {
  return {
    async version(workspaceId, name, version) {
      const row = await db
        .selectFrom('connection_versions as v')
        .innerJoin('connections as c', (j) =>
          j.onRef('c.workspace_id', '=', 'v.workspace_id').onRef('c.name', '=', 'v.name'),
        )
        .innerJoin('connection_versions as s', (j) =>
          j
            .onRef('s.workspace_id', '=', 'v.workspace_id')
            .onRef('s.name', '=', 'v.name')
            .onRef('s.version', '=', 'v.secrets_from'),
        )
        .select([
          'c.status',
          'v.type',
          'v.config',
          'v.allowed_origins',
          's.version as sealed_version',
          's.ciphertext',
        ])
        .where('v.workspace_id', '=', workspaceId)
        .where('v.name', '=', name)
        .where('v.version', '=', version)
        .executeTakeFirst();
      if (row === undefined || row.ciphertext === null) return null;
      return {
        status: row.status,
        type: row.type,
        config: row.config,
        allowedOrigins: row.allowed_origins,
        sealedVersion: row.sealed_version,
        ciphertext: row.ciphertext,
      };
    },
  };
}
