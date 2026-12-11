import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

export type TeamsConversationType = 'channel' | 'groupChat' | 'personal';

/** Where the Teams bot was added, as the install activity names it (REQ-462). */
export interface TeamsInstall {
  readonly tenantId: string;
  readonly conversationId: string;
  readonly conversationType: TeamsConversationType;
  readonly serviceUrl: string;
  readonly name: string;
}

/**
 * What recording an install did: `new` for a first install or one after a removal, `repeat` for
 * a live one seen again, with the service URL it held before the update, and `refused` when it is
 * known under another tenant.
 */
export type TeamsInstallOutcome =
  | { readonly outcome: 'new' }
  | { readonly outcome: 'repeat'; readonly previousServiceUrl: string }
  | { readonly outcome: 'refused' };

export interface TeamsConversation extends TeamsInstall {
  readonly installedAt: Date;
  /** When the bot was removed from it; null while it is installed. */
  readonly removedAt: Date | null;
}

/**
 * The conversations the Teams bot is installed in (REQ-462 part one). Teams says so with install
 * and removal activities; a removal keeps the row, so a channel pointing at it can say why it
 * stopped. Installing again where the bot was removed brings the row back.
 */
export interface TeamsConversationRepository {
  /**
   * Records an install, or refreshes the service URL, type and name of one already known; one
   * known under another tenant changes nothing.
   */
  installed(install: TeamsInstall): Promise<TeamsInstallOutcome>;
  /** Marks the conversation removed; false when it was never recorded or is already removed. */
  removed(tenantId: string, conversationId: string): Promise<boolean>;
  /** The conversation while the bot is installed in it; null when unknown or removed. */
  findInstalled(conversationId: string): Promise<TeamsConversation | null>;
  /** Every recorded conversation, installed first, then by name. */
  list(): Promise<readonly TeamsConversation[]>;
}

export function createTeamsConversationRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope,
): TeamsConversationRepository {
  const ws = scope.workspaceId;
  return {
    async installed(install) {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`relay.teams_conversations:${ws}:${install.conversationId}`}, 0))`.execute(
        db,
      );
      const prior = await sql<{
        tenant_id: string;
        service_url: string;
        removed_at: Date | null;
      }>`SELECT tenant_id, service_url, removed_at
           FROM teams_conversations
          WHERE workspace_id = ${ws}
            AND conversation_id = ${install.conversationId}
          FOR UPDATE`.execute(db);
      const row = prior.rows[0];
      if (row === undefined) {
        await db
          .insertInto('teams_conversations')
          .values({
            workspace_id: ws,
            tenant_id: install.tenantId,
            conversation_id: install.conversationId,
            conversation_type: install.conversationType,
            service_url: install.serviceUrl,
            name: install.name,
          })
          .execute();
        return { outcome: 'new' };
      }
      if (row.tenant_id !== install.tenantId) return { outcome: 'refused' };
      const wasRemoved = row.removed_at !== null;
      await db
        .updateTable('teams_conversations')
        .set({
          conversation_type: install.conversationType,
          service_url: install.serviceUrl,
          name: install.name,
          // A re-install after a removal starts again; a repeat of a live install keeps its date.
          installed_at: wasRemoved ? sql<Date>`now()` : sql<Date>`installed_at`,
          removed_at: null,
          updated_at: sql<Date>`now()`,
        })
        .where('workspace_id', '=', ws)
        .where('conversation_id', '=', install.conversationId)
        .where('tenant_id', '=', install.tenantId)
        .executeTakeFirst();
      return wasRemoved
        ? { outcome: 'new' }
        : { outcome: 'repeat', previousServiceUrl: row.service_url };
    },

    async removed(tenantId, conversationId) {
      const res = await db
        .updateTable('teams_conversations')
        .set({ removed_at: sql<Date>`now()`, updated_at: sql<Date>`now()` })
        .where('workspace_id', '=', ws)
        .where('tenant_id', '=', tenantId)
        .where('conversation_id', '=', conversationId)
        .where('removed_at', 'is', null)
        .executeTakeFirst();
      return res.numUpdatedRows > 0n;
    },

    async findInstalled(conversationId) {
      const r = await db
        .selectFrom('teams_conversations')
        .select([
          'tenant_id',
          'conversation_id',
          'conversation_type',
          'service_url',
          'name',
          'installed_at',
          'removed_at',
        ])
        .where('workspace_id', '=', ws)
        .where('conversation_id', '=', conversationId)
        .where('removed_at', 'is', null)
        .executeTakeFirst();
      return r === undefined ? null : toConversation(r);
    },

    async list() {
      const rows = await db
        .selectFrom('teams_conversations')
        .select([
          'tenant_id',
          'conversation_id',
          'conversation_type',
          'service_url',
          'name',
          'installed_at',
          'removed_at',
        ])
        .where('workspace_id', '=', ws)
        .orderBy(sql`removed_at IS NOT NULL`)
        .orderBy('name')
        .orderBy('conversation_id')
        .execute();
      return rows.map(toConversation);
    },
  };
}

function toConversation(r: {
  tenant_id: string;
  conversation_id: string;
  conversation_type: TeamsConversationType;
  service_url: string;
  name: string;
  installed_at: Date;
  removed_at: Date | null;
}): TeamsConversation {
  return {
    tenantId: r.tenant_id,
    conversationId: r.conversation_id,
    conversationType: r.conversation_type,
    serviceUrl: r.service_url,
    name: r.name,
    installedAt: r.installed_at,
    removedAt: r.removed_at,
  };
}
