import type { EmailApprovalLinkPreview } from '@relay/contract';
import type { ApprovalRepository, UnitOfWork, UserRepository } from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import { decide, type AccessResolver, type Actor } from '../lib/permissions.js';
import type { Logger } from '../observability/logger.js';
import type { ApprovalService, DecidedApproval } from './approval-service.js';
import { fail, ok, type Result } from './result.js';

/** The claims a verified link carries; the signing lives in @relay/clients, wired in. */
export interface ApprovalLinkClaims {
  readonly runId: string;
  readonly nodeId: string;
  readonly stepSeq: number;
  readonly decision: 'approve' | 'reject';
  readonly email: string;
  readonly expiresAt: number;
}

export type ApprovalLinkVerifier = (
  token: string,
  nowSeconds: number,
) =>
  | { readonly ok: true; readonly claims: ApprovalLinkClaims }
  | { readonly ok: false; readonly reason: 'malformed' | 'signature' | 'expired' };

export interface EmailApprovalLinkRepositories {
  readonly approvals: Pick<ApprovalRepository, 'atStep'>;
  readonly users: Pick<UserRepository, 'get'>;
}

export interface EmailApprovalLinkDeps {
  readonly uow: UnitOfWork<EmailApprovalLinkRepositories>;
  readonly approvals: Pick<ApprovalService, 'decide'>;
  readonly access: Pick<AccessResolver, 'workspaceId' | 'workflowOf'>;
  readonly verify: ApprovalLinkVerifier;
  readonly now?: () => number;
}

type Session = Extract<Actor, { kind: 'session' }>;

/** What the person adds on the confirm page. */
export interface ConfirmAnswers {
  readonly comment?: string | undefined;
  readonly form?: Readonly<Record<string, unknown>> | undefined;
}

export interface EmailApprovalLinkService {
  preview(token: string, actor: Session): Promise<Result<EmailApprovalLinkPreview>>;
  confirm(
    token: string,
    answers: ConfirmAnswers,
    actor: Session,
    log: Logger,
    source: AuditSource,
  ): Promise<Result<DecidedApproval>>;
}

/**
 * Approve and Reject links from approval emails (REQ-464, D-1496). A link names one gate step and
 * one decision for one address; it decides nothing by itself. The signed-in person whose email it
 * went to confirms it, and the decision then goes through the same service and checks as the
 * console's Approve button, recorded as their session with the email link noted in the audit row.
 */
export function createEmailApprovalLinkService(
  deps: EmailApprovalLinkDeps,
): EmailApprovalLinkService {
  const now = deps.now ?? Date.now;

  async function resolve(token: string, actor: Session) {
    const checked = deps.verify(token, Math.floor(now() / 1_000));
    if (!checked.ok) {
      return fail(
        'approval_link_invalid',
        checked.reason === 'expired'
          ? 'This approval link has expired; open the approval in Relay instead'
          : 'This is not an approval link this deployment sent',
      );
    }
    const { claims } = checked;
    const found = await deps.uow.transaction(async (r) => ({
      ok: true as const,
      user: await r.users.get(actor.userId),
      gate: await r.approvals.atStep(claims.runId, claims.stepSeq),
    }));
    // Forwarding the email doesn't hand the decision on: only its addressee may use the link.
    if (found.user?.email.toLowerCase() !== claims.email) {
      return fail('forbidden', 'This approval link was sent to another address');
    }
    const gate = found.gate?.nodeId === claims.nodeId ? found.gate : null;
    const workflowId = await deps.access.workflowOf('run', claims.runId);
    return ok({ claims, gate, workflowId });
  }

  const previewOf = (
    claims: ApprovalLinkClaims,
    gate: {
      readonly id: string;
      readonly status: EmailApprovalLinkPreview['approval_status'];
    } | null,
    workflowId: string | null,
  ): EmailApprovalLinkPreview => ({
    decision: claims.decision,
    run_id: claims.runId,
    node_id: claims.nodeId,
    step_seq: claims.stepSeq,
    workflow_id: workflowId,
    expires_at: new Date(claims.expiresAt * 1_000).toISOString(),
    approval_id: gate?.id ?? null,
    approval_status: gate?.status ?? null,
  });

  return {
    async preview(token, actor) {
      const found = await resolve(token, actor);
      if (!found.ok) return found;
      const { claims, gate, workflowId } = found.value;
      return ok(previewOf(claims, gate, workflowId));
    },
    async confirm(token, answers, actor, log, source) {
      const found = await resolve(token, actor);
      if (!found.ok) return found;
      const { claims, gate, workflowId } = found.value;
      // The route has no :approvalId for the permission hook, so the workflow is checked here,
      // first, as the console's hook would.
      const verdict = decide(actor, 'approvals:decide', {
        workspaceId: deps.access.workspaceId,
        ...(workflowId === null ? {} : { workflowId }),
      });
      if (!verdict.allowed) {
        return fail('forbidden', 'Your role does not allow deciding approvals for this workflow');
      }
      if (gate === null) return fail('not_found', 'No approval is bound to that step');
      if (gate.status !== 'pending') {
        return fail('approval_already_decided', `Approval ${gate.id} is already ${gate.status}`);
      }
      const res = await deps.approvals.decide(
        gate.id,
        claims.decision === 'approve' ? 'approved' : 'rejected',
        {
          actor,
          link: 'email',
          ...(answers.comment === undefined ? {} : { comment: answers.comment }),
          ...(answers.form === undefined ? {} : { form: answers.form }),
        },
        log,
        source,
      );
      log.info(
        {
          run_id: claims.runId,
          step_seq: claims.stepSeq,
          approval_id: gate.id,
          outcome: res.ok ? 'decided' : res.error.code,
        },
        'approval email link confirm',
      );
      return res;
    },
  };
}
