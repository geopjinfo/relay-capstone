import type { ErrorBody, TeamsConversationList } from '@relay/contract';
import type { TeamsConversationService } from '../services/teams-conversation-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface TeamsConversationController {
  list(): Promise<HttpResult<TeamsConversationList | ErrorBody>>;
}

/**
 * `botUrl` builds a conversation's Bot Connector URL; it comes from the wiring, since a
 * controller takes contract types only.
 */
export function createTeamsConversationController(
  service: TeamsConversationService,
  botUrl: (serviceUrl: string, conversationId: string) => string,
): TeamsConversationController {
  return {
    async list() {
      const res = await service.installed();
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.listTeamsConversations,
        body: {
          conversations: res.value.map((c) => ({
            conversation_id: c.conversationId,
            conversation_type: c.conversationType,
            name: c.name,
            bot_url: botUrl(c.serviceUrl, c.conversationId),
            installed_at: c.installedAt.toISOString(),
          })),
        },
      };
    },
  };
}
