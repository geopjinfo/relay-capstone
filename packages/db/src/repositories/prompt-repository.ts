import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

/** One version of a registry prompt (REQ-282). */
export interface PromptVersion {
  readonly name: string;
  readonly version: number;
  /** The lowercase hex sha256 of `body`, the address an ai or agent node names it by. */
  readonly hash: string;
  readonly body: string;
  readonly createdBy: string;
  readonly createdAt: Date;
}

/** The most rows one list answers; a workspace past it pages by name in a later part. */
export const PROMPT_LIST_MAX = 200;

export interface PromptRepository {
  /** The newest version of each prompt, by name. */
  listCurrent(): Promise<PromptVersion[]>;
  /** Every version of one prompt, newest first; empty when there is none. */
  history(name: string): Promise<PromptVersion[]>;
  /**
   * Appends the next version of `name`, unless its newest version already has this text, which
   * comes back with `created: false`. Holds a transaction lock per name, so two saves number in
   * turn; the caller must be in a transaction.
   */
  save(
    name: string,
    body: string,
    hash: string,
    actor: string,
  ): Promise<{ readonly prompt: PromptVersion; readonly created: boolean }>;
  /** The text of each hash this workspace has, for publish to freeze (REQ-282). */
  bodiesByHash(hashes: readonly string[]): Promise<ReadonlyMap<string, string>>;
}

const COLUMNS = ['name', 'version', 'hash', 'body', 'created_by', 'created_at'] as const;

interface PromptRow {
  name: string;
  version: number;
  hash: string;
  body: string;
  created_by: string;
  created_at: Date;
}

const toPrompt = (row: PromptRow): PromptVersion => ({
  name: row.name,
  version: row.version,
  hash: row.hash,
  body: row.body,
  createdBy: row.created_by,
  createdAt: row.created_at,
});

/** The api's prompt registry; workers never read it, since publish freezes the text. */
export function createPromptRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): PromptRepository {
  const ws = scope.workspaceId;
  const prompts = () => db.selectFrom('prompts').select(COLUMNS).where('workspace_id', '=', ws);
  return {
    async listCurrent() {
      const rows = await prompts()
        .distinctOn('name')
        .orderBy('name')
        .orderBy('version', 'desc')
        .limit(PROMPT_LIST_MAX)
        .execute();
      return rows.map(toPrompt);
    },

    async history(name) {
      const rows = await prompts()
        .where('name', '=', name)
        .orderBy('version', 'desc')
        .limit(PROMPT_LIST_MAX)
        .execute();
      return rows.map(toPrompt);
    },

    async save(name, body, hash, actor) {
      // Namespaced apart from other advisory locks; released when the caller's transaction ends.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`prompts:${ws}:${name}`}, 0))`.execute(
        db,
      );
      const newest = await prompts()
        .where('name', '=', name)
        .orderBy('version', 'desc')
        .limit(1)
        .executeTakeFirst();
      if (newest?.hash === hash) return { prompt: toPrompt(newest), created: false };
      const row = await db
        .insertInto('prompts')
        .values({
          workspace_id: ws,
          name,
          version: (newest?.version ?? 0) + 1,
          hash,
          body,
          created_by: actor,
        })
        .returning(COLUMNS)
        .executeTakeFirstOrThrow();
      return { prompt: toPrompt(row), created: true };
    },

    async bodiesByHash(hashes) {
      if (hashes.length === 0) return new Map();
      const rows = await db
        .selectFrom('prompts')
        .select(['hash', 'body'])
        .distinctOn('hash')
        .where('workspace_id', '=', ws)
        .where('hash', 'in', [...hashes])
        .orderBy('hash')
        .execute();
      return new Map(rows.map((r) => [r.hash, r.body]));
    },
  };
}
