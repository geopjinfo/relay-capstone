import { WorkspaceKeyShreddedError } from '@relay/engine';
import { sql, type Kysely } from 'kysely';
import type { Database, SecretStatusColumn } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

/** A workspace's data key as stored: wrapped by the KEK `kekId` names, never in the clear. */
export interface WorkspaceKey {
  readonly kekId: string;
  readonly wrappedKey: Buffer;
}

export type SecretStatus = SecretStatusColumn;

/** One version's metadata; the ciphertext never leaves the repository through the api. */
export interface SecretVersion {
  readonly name: string;
  readonly version: number;
  readonly status: SecretStatus;
  readonly createdAt: Date;
  readonly revokedAt: Date | null;
}

export interface SecretSummary {
  readonly name: string;
  /** The newest active version, which a new run pins; null when every version is revoked. */
  readonly currentVersion: number | null;
  readonly versions: number;
  readonly updatedAt: Date;
}

export type SecretRevokeOutcome = 'revoked' | 'already_revoked' | 'not_found';

/**
 * A workspace's secrets as the api manages them (REQ-223). Writes go through the workspace key
 * row, locked first, so two writers in one workspace queue rather than race for a version.
 */
export interface SecretRepository {
  /** The workspace key, locked until the transaction ends; null when the workspace has none. */
  lockKey(): Promise<WorkspaceKey | null>;
  /** Stores `key` unless a concurrent writer stored one first; returns the stored one, locked. */
  createKey(key: WorkspaceKey): Promise<WorkspaceKey>;
  /** Replaces the wrapped form after a KEK rotation; the data key itself is unchanged. */
  rewrapKey(key: WorkspaceKey): Promise<void>;
  /** The next version number for `name`; call with the key locked. */
  nextVersion(name: string): Promise<number>;
  addVersion(name: string, version: number, ciphertext: Buffer): Promise<SecretVersion>;
  /** Every secret name with its current version, by name. */
  list(): Promise<readonly SecretSummary[]>;
  /** Every version of `name`, newest first; empty when there is no such secret. */
  versions(name: string): Promise<readonly SecretVersion[]>;
  revoke(name: string, version: number): Promise<SecretRevokeOutcome>;
  /** The newest active version of each name; a name with none is missing from the map. */
  currentVersions(names: readonly string[]): Promise<ReadonlyMap<string, number>>;
  /** The workspace's org, which picks its KEK when the org has its own (REQ-763). */
  orgId(): Promise<string>;
  /** The workspace key without a lock, for reads that open values (webhook signing). */
  readKey(): Promise<WorkspaceKey | null>;
  /** Up to `limit` active versions of `name`, newest first, with their sealed values. */
  activeVersions(
    name: string,
    limit: number,
  ): Promise<readonly { readonly version: number; readonly ciphertext: Buffer }[]>;
}

const VERSION_COLUMNS = ['name', 'version', 'status', 'created_at', 'revoked_at'] as const;

interface VersionRow {
  name: string;
  version: number;
  status: SecretStatus;
  created_at: Date;
  revoked_at: Date | null;
}

const toVersion = (r: VersionRow): SecretVersion => ({
  name: r.name,
  version: r.version,
  status: r.status,
  createdAt: r.created_at,
  revokedAt: r.revoked_at,
});

// kek_id has to match its hex check; a shredded row never names a real KEK.
const SHREDDED_KEK_ID = '0000000000000000';

type KeyRow = { kek_id: string; wrapped_key: Buffer; shredded_at: Date | null };

function liveKey(workspaceId: string, row: KeyRow | undefined): WorkspaceKey | null {
  if (row === undefined) return null;
  if (row.shredded_at !== null) throw new WorkspaceKeyShreddedError(workspaceId);
  return { kekId: row.kek_id, wrappedKey: row.wrapped_key };
}

export function createSecretRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope,
): SecretRepository {
  const ws = scope.workspaceId;

  async function lockKey(): Promise<WorkspaceKey | null> {
    const row = await db
      .selectFrom('workspace_keys')
      .select(['kek_id', 'wrapped_key', 'shredded_at'])
      .where('workspace_id', '=', ws)
      .forUpdate()
      .executeTakeFirst();
    return liveKey(ws, row);
  }

  return {
    lockKey,

    async createKey(key) {
      // A concurrent first write blocks on this insert until the other commits, then finds its row.
      await db
        .insertInto('workspace_keys')
        .values({ workspace_id: ws, kek_id: key.kekId, wrapped_key: key.wrappedKey })
        .onConflict((oc) => oc.column('workspace_id').doNothing())
        .execute();
      const stored = await lockKey();
      if (stored === null) throw new Error(`workspace key for ${ws} vanished after insert`);
      return stored;
    },

    async rewrapKey(key) {
      await db
        .updateTable('workspace_keys')
        .set({ kek_id: key.kekId, wrapped_key: key.wrappedKey, rewrapped_at: sql<Date>`now()` })
        .where('workspace_id', '=', ws)
        .execute();
    },

    async nextVersion(name) {
      const row = await db
        .selectFrom('secrets')
        .select((eb) => eb.fn.max<number | null>('version').as('max'))
        .where('workspace_id', '=', ws)
        .where('name', '=', name)
        .executeTakeFirst();
      return (row?.max ?? 0) + 1;
    },

    async addVersion(name, version, ciphertext) {
      const row = await db
        .insertInto('secrets')
        .values({ workspace_id: ws, name, version, ciphertext })
        .returning(VERSION_COLUMNS)
        .executeTakeFirstOrThrow();
      return toVersion(row);
    },

    async list() {
      const rows = await db
        .selectFrom('secrets')
        .select((eb) => [
          'name',
          eb.fn.max('version').filterWhere('status', '=', 'active').as('current_version'),
          eb.fn.countAll<string>().as('versions'),
          eb.fn.max('created_at').as('updated_at'),
        ])
        .where('workspace_id', '=', ws)
        .groupBy('name')
        .orderBy('name')
        .execute();
      return rows.map((r) => ({
        name: r.name,
        currentVersion: r.current_version,
        versions: Number(r.versions),
        updatedAt: r.updated_at,
      }));
    },

    async versions(name) {
      const rows = await db
        .selectFrom('secrets')
        .select(VERSION_COLUMNS)
        .where('workspace_id', '=', ws)
        .where('name', '=', name)
        .orderBy('version', 'desc')
        .execute();
      return rows.map(toVersion);
    },

    async revoke(name, version) {
      const res = await db
        .updateTable('secrets')
        .set({ status: 'revoked', revoked_at: sql<Date>`now()` })
        .where('workspace_id', '=', ws)
        .where('name', '=', name)
        .where('version', '=', version)
        .where('status', '=', 'active')
        .executeTakeFirst();
      if (Number(res.numUpdatedRows) === 1) return 'revoked';
      const found = await db
        .selectFrom('secrets')
        .select('version')
        .where('workspace_id', '=', ws)
        .where('name', '=', name)
        .where('version', '=', version)
        .executeTakeFirst();
      return found === undefined ? 'not_found' : 'already_revoked';
    },

    async currentVersions(names) {
      if (names.length === 0) return new Map();
      const rows = await db
        .selectFrom('secrets')
        .select((eb) => ['name', eb.fn.max<number>('version').as('version')])
        .where('workspace_id', '=', ws)
        .where('name', 'in', names)
        .where('status', '=', 'active')
        .groupBy('name')
        .execute();
      return new Map(rows.map((r) => [r.name, r.version]));
    },

    async orgId() {
      const row = await db
        .selectFrom('workspaces')
        .select('org_id')
        .where('id', '=', ws)
        .executeTakeFirstOrThrow();
      return row.org_id;
    },

    async readKey() {
      const row = await db
        .selectFrom('workspace_keys')
        .select(['kek_id', 'wrapped_key', 'shredded_at'])
        .where('workspace_id', '=', ws)
        .executeTakeFirst();
      return liveKey(ws, row);
    },

    activeVersions: (name, limit) =>
      db
        .selectFrom('secrets')
        .select(['version', 'ciphertext'])
        .where('workspace_id', '=', ws)
        .where('name', '=', name)
        .where('status', '=', 'active')
        .orderBy('version', 'desc')
        .limit(limit)
        .execute(),
  };
}

/** A pinned version as the worker reads it at step time. */
export interface PinnedSecret {
  readonly status: SecretStatus;
  readonly ciphertext: Buffer;
}

/**
 * The worker's read of the secrets store (REQ-223 part two). It runs as `relay_worker`, which
 * may only select, by the run's own workspace id; the api's scoped repository never serves it.
 */
export interface SecretReader {
  key(workspaceId: string): Promise<WorkspaceKey | null>;
  /** One version; null when the row doesn't exist. */
  version(workspaceId: string, name: string, version: number): Promise<PinnedSecret | null>;
}

export function createSecretReader(db: Kysely<Database>): SecretReader {
  return {
    async key(workspaceId) {
      const row = await db
        .selectFrom('workspace_keys')
        .select(['kek_id', 'wrapped_key', 'shredded_at'])
        .where('workspace_id', '=', workspaceId)
        .executeTakeFirst();
      return liveKey(workspaceId, row);
    },
    async version(workspaceId, name, version) {
      const row = await db
        .selectFrom('secrets')
        .select(['status', 'ciphertext'])
        .where('workspace_id', '=', workspaceId)
        .where('name', '=', name)
        .where('version', '=', version)
        .executeTakeFirst();
      return row === undefined ? null : { status: row.status, ciphertext: row.ciphertext };
    },
  };
}

/** A workspace key that is not wrapped under the current KEK, for the rewrap tool. */
export interface StaleWorkspaceKey extends WorkspaceKey {
  readonly workspaceId: string;
  readonly orgId: string;
}

/**
 * Which KEK each key should be under (REQ-763): its org's own KEK when the org has one, else the
 * install's. A plain id means every org uses that one.
 */
export interface KekTargets {
  readonly install: string;
  readonly orgs: Readonly<Record<string, string>>;
}

const targetsOf = (t: string | KekTargets): KekTargets =>
  typeof t === 'string' ? { install: t, orgs: {} } : t;

/**
 * Workspace keys across every workspace, for the operator's rewrap tool after a KEK rotation
 * (RUNBOOK "Secrets KEK rotation"). It runs as the owner, never as the api's role.
 */
export interface WorkspaceKeyRepository {
  /**
   * Up to `limit` keys not wrapped under their target KEK, by workspace id after `after`, locked,
   * skipping any another rewrap holds; only `orgId`'s when given.
   */
  lockStale(
    target: string | KekTargets,
    after: string,
    limit: number,
    orgId?: string,
  ): Promise<readonly StaleWorkspaceKey[]>;
  /** Stores the new wrap only if the row still has the old KEK id; false when it changed. */
  rewrap(key: StaleWorkspaceKey, next: WorkspaceKey): Promise<boolean>;
  /** Keys not wrapped under their target, counted without locks; what a rewrap left behind. */
  countStale(target: string | KekTargets, orgId?: string): Promise<number>;
  /**
   * Whether this connection's role sees every workspace's key: it owns the table, bypasses RLS
   * or is a superuser. The api's role sees none outside a request, so a rewrap as the api would
   * find nothing and report success.
   */
  seesEveryWorkspace(): Promise<boolean>;
  /**
   * Destroys the data key of every workspace in the org that still has a live one (REQ-763) and
   * returns those workspace ids; a second call finds none. Owner only: the api can't set
   * shredded_at.
   */
  shredOrg(orgId: string): Promise<readonly string[]>;
  /** A typo in the operator's org id must fail, not shred nothing and report success. */
  orgExists(orgId: string): Promise<boolean>;
}

export function createWorkspaceKeyRepository(db: Kysely<Database>): WorkspaceKeyRepository {
  // Live keys not under their target KEK; the org decides the target when it has its own KEK.
  const staleKeys = (target: string | KekTargets, orgId: string | undefined) => {
    const t = targetsOf(target);
    const q = db
      .selectFrom('workspace_keys as k')
      .innerJoin('workspaces as w', 'w.id', 'k.workspace_id')
      .where('k.shredded_at', 'is', null)
      .where(
        sql<boolean>`k.kek_id <> coalesce(${JSON.stringify(t.orgs)}::jsonb ->> w.org_id, ${t.install})`,
      );
    return orgId === undefined ? q : q.where('w.org_id', '=', orgId);
  };
  return {
    async lockStale(target, after, limit, orgId) {
      const rows = await staleKeys(target, orgId)
        .select(['k.workspace_id', 'k.kek_id', 'k.wrapped_key', 'w.org_id'])
        .where('k.workspace_id', '>', after)
        .orderBy('k.workspace_id')
        .limit(limit)
        .forUpdate(['k'])
        .skipLocked()
        .execute();
      return rows.map((r) => ({
        workspaceId: r.workspace_id,
        kekId: r.kek_id,
        wrappedKey: r.wrapped_key,
        orgId: r.org_id,
      }));
    },

    async rewrap(key, next) {
      const res = await db
        .updateTable('workspace_keys')
        .set({ kek_id: next.kekId, wrapped_key: next.wrappedKey, rewrapped_at: sql<Date>`now()` })
        .where('workspace_id', '=', key.workspaceId)
        .where('kek_id', '=', key.kekId)
        .executeTakeFirst();
      return Number(res.numUpdatedRows) === 1;
    },

    async countStale(target, orgId) {
      const row = await staleKeys(target, orgId)
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .executeTakeFirstOrThrow();
      return Number(row.n);
    },

    async shredOrg(orgId) {
      // A workspace that never sealed anything gets a shredded row too, so its first write later
      // can't mint a fresh live key (createKey's insert does nothing on conflict).
      const tombstones = await db
        .insertInto('workspace_keys')
        .columns(['workspace_id', 'kek_id', 'wrapped_key', 'shredded_at'])
        .expression((eb) =>
          eb
            .selectFrom('workspaces')
            .select([
              'id',
              sql<string>`${SHREDDED_KEK_ID}`.as('kek_id'),
              sql<Buffer>`''::bytea`.as('wrapped_key'),
              sql<Date>`now()`.as('shredded_at'),
            ])
            .where('org_id', '=', orgId)
            .where((w2) =>
              w2.not(
                w2.exists(
                  w2
                    .selectFrom('workspace_keys as k')
                    .select('k.workspace_id')
                    .whereRef('k.workspace_id', '=', 'workspaces.id'),
                ),
              ),
            ),
        )
        .onConflict((oc) => oc.column('workspace_id').doNothing())
        .returning('workspace_id')
        .execute();
      const rows = await db
        .updateTable('workspace_keys')
        .set({ wrapped_key: Buffer.alloc(0), shredded_at: sql<Date>`now()` })
        .where('shredded_at', 'is', null)
        .where('workspace_id', 'in', (eb) =>
          eb.selectFrom('workspaces').select('id').where('org_id', '=', orgId),
        )
        .returning('workspace_id')
        .execute();
      return [...tombstones, ...rows].map((r) => r.workspace_id).sort();
    },

    async orgExists(orgId) {
      const row = await db
        .selectFrom('organizations')
        .select('id')
        .where('id', '=', orgId)
        .executeTakeFirst();
      return row !== undefined;
    },

    async seesEveryWorkspace() {
      const res = await sql<{ ok: boolean }>`
        SELECT r.rolsuper OR r.rolbypassrls OR pg_has_role(current_user, c.relowner, 'USAGE') AS ok
          FROM pg_roles r, pg_class c
         WHERE r.rolname = current_user AND c.oid = 'workspace_keys'::regclass`.execute(db);
      return res.rows[0]?.ok === true;
    },
  };
}
