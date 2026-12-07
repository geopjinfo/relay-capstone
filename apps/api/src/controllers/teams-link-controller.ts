import type {
  ErrorBody,
  TeamsLink,
  TeamsLinkConfirm,
  TeamsLinkList,
  TeamsLinkPreview,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { TeamsLinkService, TeamsLinkView } from '../services/teams-link-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface TeamsLinkController {
  preview(code: string): Promise<HttpResult<TeamsLinkPreview | ErrorBody>>;
  link(
    userId: string,
    body: TeamsLinkConfirm,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<TeamsLink | ErrorBody>>;
  list(userId: string): Promise<HttpResult<TeamsLinkList | ErrorBody>>;
  unlink(
    userId: string,
    tenantId: string,
    aadObjectId: string,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<null | ErrorBody>>;
}

const toWire = (l: TeamsLinkView): TeamsLink => ({
  tenant_id: l.tenantId,
  aad_object_id: l.aadObjectId,
  linked_at: l.linkedAt.toISOString(),
});

export function createTeamsLinkController(service: TeamsLinkService): TeamsLinkController {
  return {
    async preview(code) {
      const res = await service.preview(code);
      if (!res.ok) return toErrorResult(res.error);
      const p = res.value;
      return {
        status: SUCCESS_STATUS.previewTeamsLink,
        body: {
          tenant_id: p.tenantId,
          aad_object_id: p.aadObjectId,
          user_name: p.userName,
          expires_at: p.expiresAt.toISOString(),
        },
      };
    },
    async link(userId, body, log, source) {
      const expected = { tenantId: body.tenant_id, aadObjectId: body.aad_object_id };
      const res = await service.link(userId, body.code, expected, log, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.linkTeams, body: toWire(res.value) };
    },
    async list(userId) {
      const res = await service.list(userId);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.listTeamsLinks, body: { links: res.value.map(toWire) } };
    },
    async unlink(userId, tenantId, aadObjectId, log, source) {
      const res = await service.unlink(userId, { tenantId, aadObjectId }, log, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.unlinkTeams, body: null };
    },
  };
}
