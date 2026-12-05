import { sql, type Kysely, type Selectable } from 'kysely';
import type { Database } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

const COLUMNS = ['key', 'value', 'version', 'changed_by', 'changed_at'] as const;
export type StoredSetting = Pick<
  Selectable<Database['workspace_settings']>,
  (typeof COLUMNS)[number]
>;
export type SettingValue = number | null | Record<string, unknown>;
type Changed = { before: StoredSetting | undefined; after: StoredSetting } | undefined;

export interface SettingsRepository {
  get(key: string): Promise<StoredSetting | undefined>;
  list(): Promise<StoredSetting[]>;
  put(key: string, version: number, value: SettingValue, actor: string): Promise<Changed>;
  /** The workspace's org settings (REQ-450). */
  listOrg(): Promise<StoredSetting[]>;
  /** The workspace's org id when `userId` is an owner or admin of it, else undefined. */
  orgAdminOf(userId: string): Promise<string | undefined>;
  putOrg(
    orgId: string,
    key: string,
    version: number,
    value: SettingValue,
    actor: string,
  ): Promise<Changed>;
}

export function createSettingsRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope,
): SettingsRepository {
  const read = () =>
    db
      .selectFrom('workspace_settings')
      .select(COLUMNS)
      .where('workspace_id', '=', scope.workspaceId);
  const scopedOrg = db
    .selectFrom('workspaces')
    .select('org_id')
    .where('id', '=', scope.workspaceId);
  return {
    get: (key) => read().where('key', '=', key).executeTakeFirst(),
    list: () => read().execute(),
    async put(key, version, value, actor) {
      const fields = { value: JSON.stringify(value), version: version + 1, changed_by: actor };
      if (version === 0) {
        const after = await db
          .insertInto('workspace_settings')
          .values({ ...fields, workspace_id: scope.workspaceId, key })
          .onConflict((oc) => oc.columns(['workspace_id', 'key']).doNothing())
          .returning(COLUMNS)
          .executeTakeFirst();
        return after === undefined ? undefined : { before: undefined, after };
      }
      const before = await read()
        .where('key', '=', key)
        .where('version', '=', version)
        .executeTakeFirst();
      if (before === undefined) return undefined;
      const after = await db
        .updateTable('workspace_settings')
        .set({ ...fields, changed_at: sql`now()` })
        .where('workspace_id', '=', scope.workspaceId)
        .where('key', '=', key)
        .where('version', '=', version)
        .returning(COLUMNS)
        .executeTakeFirst();
      return after === undefined ? undefined : { before, after };
    },
    listOrg: () =>
      db.selectFrom('org_settings').select(COLUMNS).where('org_id', 'in', scopedOrg).execute(),
    async orgAdminOf(userId) {
      const row = await db
        .selectFrom('org_memberships')
        .select('org_id')
        .where('org_id', 'in', scopedOrg)
        .where('user_id', '=', userId)
        .where('role', 'in', ['owner', 'admin'])
        .executeTakeFirst();
      return row?.org_id;
    },
    async putOrg(orgId, key, version, value, actor) {
      const fields = { value: JSON.stringify(value), version: version + 1, changed_by: actor };
      if (version === 0) {
        const after = await db
          .insertInto('org_settings')
          .values({ ...fields, org_id: orgId, key })
          .onConflict((oc) => oc.columns(['org_id', 'key']).doNothing())
          .returning(COLUMNS)
          .executeTakeFirst();
        return after === undefined ? undefined : { before: undefined, after };
      }
      const current = db
        .selectFrom('org_settings')
        .select(COLUMNS)
        .where('org_id', '=', orgId)
        .where('key', '=', key)
        .where('version', '=', version);
      const before = await current.executeTakeFirst();
      if (before === undefined) return undefined;
      const after = await db
        .updateTable('org_settings')
        .set({ ...fields, changed_at: sql`now()` })
        .where('org_id', '=', orgId)
        .where('key', '=', key)
        .where('version', '=', version)
        .returning(COLUMNS)
        .executeTakeFirst();
      return after === undefined ? undefined : { before, after };
    },
  };
}
