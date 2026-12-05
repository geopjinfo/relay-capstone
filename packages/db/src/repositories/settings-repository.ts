import { sql, type Kysely, type Selectable } from 'kysely';
import type { Database } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

const COLUMNS = ['key', 'value', 'version', 'changed_by', 'changed_at'] as const;
export type StoredSetting = Pick<
  Selectable<Database['workspace_settings']>,
  (typeof COLUMNS)[number]
>;

export interface SettingsRepository {
  list(): Promise<StoredSetting[]>;
  /** Serialize changes to either session limit, including when neither row exists yet. */
  lockSessionPolicy(): Promise<void>;
  put(
    key: string,
    version: number,
    value: number,
    actor: string,
  ): Promise<{ before: StoredSetting | undefined; after: StoredSetting } | undefined>;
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
  return {
    list: () => read().execute(),
    async lockSessionPolicy() {
      await sql`select pg_advisory_xact_lock(hashtext('relay.session_policy'), hashtext(${scope.workspaceId}))`.execute(
        db,
      );
    },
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
  };
}
