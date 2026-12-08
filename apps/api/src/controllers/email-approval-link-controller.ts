import type { DecisionResponse, EmailApprovalLinkPreview, ErrorBody } from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Actor } from '../lib/permissions.js';
import type { Logger } from '../observability/logger.js';
import type {
  ConfirmAnswers,
  EmailApprovalLinkService,
} from '../services/email-approval-link-service.js';
import { toApproval } from './approval-mappers.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

type Session = Extract<Actor, { kind: 'session' }>;
type Res<T> = Promise<HttpResult<T | ErrorBody>>;

export interface EmailApprovalLinkController {
  preview(token: string, actor: Session): Res<EmailApprovalLinkPreview>;
  confirm(
    token: string,
    answers: ConfirmAnswers,
    actor: Session,
    log: Logger,
    source: AuditSource,
  ): Res<DecisionResponse>;
}

export function createEmailApprovalLinkController(
  service: EmailApprovalLinkService,
): EmailApprovalLinkController {
  return {
    async preview(token, actor) {
      const res = await service.preview(token, actor);
      return res.ok ? { status: 200, body: res.value } : toErrorResult(res.error);
    },
    async confirm(token, answers, actor, log, source) {
      const res = await service.confirm(token, answers, actor, log, source);
      return res.ok
        ? {
            status: SUCCESS_STATUS.decideApproval,
            body: { ...toApproval(res.value.approval), run_status: res.value.runStatus },
          }
        : toErrorResult(res.error);
    },
  };
}
