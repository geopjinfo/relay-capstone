import type {
  ErrorBody,
  SlackLink,
  SlackLinkConfirm,
  SlackLinkList,
  SlackLinkPreview,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { SlackLinkService, SlackLinkView } from '../services/slack-link-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface SlackLinkController {
  preview(code: string): Promise<HttpResult<SlackLinkPreview | ErrorBody>>;
  link(
    userId: string,
    body: SlackLinkConfirm,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<SlackLink | ErrorBody>>;
  list(userId: string): Promise<HttpResult<SlackLinkList | ErrorBody>>;
  unlink(
    userId: string,
    teamId: string,
    slackUserId: string,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<null | ErrorBody>>;
}

const toWire = (l: SlackLinkView): SlackLink => ({
  slack_team_id: l.teamId,
  slack_user_id: l.userId,
  linked_at: l.linkedAt.toISOString(),
});

export function createSlackLinkController(service: SlackLinkService): SlackLinkController {
  return {
    async preview(code) {
      const res = await service.preview(code);
      if (!res.ok) return toErrorResult(res.error);
      const p = res.value;
      return {
        status: SUCCESS_STATUS.previewSlackLink,
        body: {
          slack_team_id: p.teamId,
          slack_user_id: p.userId,
          slack_user_name: p.userName,
          slack_team_domain: p.teamDomain,
          expires_at: p.expiresAt.toISOString(),
        },
      };
    },
    async link(userId, body, log, source) {
      const expected =
        body.slack_team_id === undefined || body.slack_user_id === undefined
          ? null
          : { teamId: body.slack_team_id, userId: body.slack_user_id };
      const res = await service.link(userId, body.code, expected, log, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.linkSlack, body: toWire(res.value) };
    },
    async list(userId) {
      const res = await service.list(userId);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.listSlackLinks, body: { links: res.value.map(toWire) } };
    },
    async unlink(userId, teamId, slackUserId, log, source) {
      const res = await service.unlink(userId, { teamId, userId: slackUserId }, log, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.unlinkSlack, body: null };
    },
  };
}
