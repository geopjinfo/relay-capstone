import type { TeamsConversation, TeamsConversationRepository, UnitOfWork } from '@relay/db';
import { ok, type Result } from './result.js';

export interface TeamsConversationService {
  /** Where the bot is installed now, by name; removed conversations are left out. */
  installed(): Promise<Result<readonly TeamsConversation[]>>;
}

/** Lets an admin pick a conversation for a `teams_bot` endpoint (REQ-462 part three). */
export function createTeamsConversationService(deps: {
  readonly uow: UnitOfWork<{
    readonly teamsConversations: Pick<TeamsConversationRepository, 'list'>;
  }>;
}): TeamsConversationService {
  return {
    installed: () =>
      deps.uow.transaction(async (r) =>
        ok((await r.teamsConversations.list()).filter((c) => c.removedAt === null)),
      ),
  };
}
