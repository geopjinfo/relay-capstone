import { ErrorBody, TeamsConversationList } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { TeamsConversationController } from '../controllers/teams-conversation-controller.js';
import { sendResult } from './send-result.js';

/**
 * Where the Teams bot is installed (REQ-462 part three), for an admin picking the conversation a
 * `teams_bot` endpoint posts to. Registered only with `RELAY_TEAMS_APPROVALS` on.
 */
export function teamsConversationRoutes(controller: TeamsConversationController): RouteRegistrar {
  return (app) => {
    app.get(
      '/teams/conversations',
      {
        schema: {
          tags: ['teams'],
          description:
            'The Teams conversations the bot is installed in, by name, each with the URL a ' +
            '`teams_bot` endpoint for it uses.',
          response: {
            200: TeamsConversationList,
            401: ErrorBody,
            403: ErrorBody,
            500: ErrorBody,
            503: ErrorBody,
          },
        },
      },
      async (_req, reply) => sendResult(reply, await controller.list()),
    );
  };
}
