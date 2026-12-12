import type { ErrorBody } from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import {
  readTeamsActivity,
  sameServiceUrl,
  type TeamsActivityBody,
} from '../lib/teams-activity.js';
import type { Logger } from '../observability/logger.js';
import type { TeamsActivityService } from '../services/teams-activity-service.js';
import type { TeamsCard, TeamsPressService } from '../services/teams-press-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface TeamsActivityController {
  /**
   * One activity whose Bot Framework token was checked; `tokenServiceUrl` is the token's own
   * serviceUrl claim, which the activity must repeat.
   */
  receive(
    activity: TeamsActivityBody,
    tokenServiceUrl: string,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<null | TeamsInvokeAnswer | ErrorBody>>;
}

/**
 * An Adaptive Card action's answer, in the invoke response's body: Teams shows the card in
 * place of the pressed one, to the person who pressed.
 */
export interface TeamsInvokeAnswer {
  readonly statusCode: 200;
  readonly type: 'application/vnd.microsoft.card.adaptive';
  readonly value: TeamsCard;
}

export function createTeamsActivityController(
  service: TeamsActivityService,
  tenantId: string,
  presses: TeamsPressService,
): TeamsActivityController {
  return {
    async receive(activity, tokenServiceUrl, log, source) {
      // The token binds the service URL: a replayed token can't point the bot somewhere else.
      if (!sameServiceUrl(tokenServiceUrl, activity.serviceUrl)) {
        log.warn('teams activity service URL does not match its token');
        return toErrorResult({
          code: 'webhook_signature_invalid',
          message: 'The activity does not match its Bot Framework token',
        });
      }
      const read = readTeamsActivity(activity, tenantId);
      if (!read.ok) {
        log.warn({ reason: read.reason }, 'teams activity refused');
        return read.reason === 'malformed'
          ? toErrorResult({ code: 'invalid_request', message: 'Not a usable Teams activity' })
          : toErrorResult({
              code: 'forbidden',
              message: 'Relay takes Teams activities from its own tenant and Bot Connector only',
            });
      }
      if (read.event.kind === 'press') {
        const card = await presses.press(read.event, log, source);
        return {
          status: SUCCESS_STATUS.teamsActivity,
          body: { statusCode: 200, type: 'application/vnd.microsoft.card.adaptive', value: card },
        };
      }
      await service.receive(read.event, log, source);
      return { status: SUCCESS_STATUS.teamsActivity, body: null };
    },
  };
}
