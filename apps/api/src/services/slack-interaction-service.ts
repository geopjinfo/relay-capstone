import type { WorkspaceRole } from '@relay/contract';
import type { ApprovalRepository, SlackLinkRepository, UnitOfWork } from '@relay/db';
import type { AuditSource, AuthTrail } from '../lib/audit-source.js';
import { decide, type AccessResolver, type Actor } from '../lib/permissions.js';
import type { Logger } from '../observability/logger.js';
import type { ApprovalService } from './approval-service.js';
import type { SlackLinkService } from './slack-link-service.js';

/** One Approve or Reject press, from a payload whose signature was already checked. */
export interface SlackClick {
  readonly teamId: string;
  readonly teamDomain: string;
  readonly userId: string;
  readonly userName: string;
  readonly action: 'approve' | 'reject';
  readonly runId: string;
  readonly nodeId: string;
  /** What the person typed in the message's reason box, trimmed; absent when empty. */
  readonly reason?: string;
}

/**
 * What goes back through the click's `response_url`: a note only the clicker sees, or the
 * message itself replaced with where the approval ended.
 */
export type SlackReply =
  | { readonly kind: 'private'; readonly text: string }
  | { readonly kind: 'final'; readonly text: string };

export interface SlackInteractionService {
  /** `trail` is the interaction request's ids, for the decision's audit row. */
  press(click: SlackClick, log: Logger, trail: AuthTrail): Promise<SlackReply>;
}

export interface SlackInteractionRepositories {
  readonly slackLinks: Pick<SlackLinkRepository, 'userFor'>;
  readonly approvals: Pick<ApprovalRepository, 'pendingAt' | 'listForRun'>;
}

export interface SlackInteractionDeps {
  readonly uow: UnitOfWork<SlackInteractionRepositories>;
  readonly links: Pick<SlackLinkService, 'offer'>;
  readonly approvals: Pick<ApprovalService, 'decide'>;
  readonly access: AccessResolver;
  /** The console's address, for the link an unlinked person is offered. */
  readonly publicUrl: string;
  /** Whether a person with this role must enrol TOTP before acting, as a session is held. */
  readonly mustEnrolTotp?: (userId: string, role: WorkspaceRole) => Promise<boolean>;
}

/** Slack's own escaping for text it renders: only these three characters are special. */
export const slackEscape = (v: string): string =>
  v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Ids from definitions and runs, kept to plain id characters as the outbound message does
// (REQ-440), so nothing in them can become a mention, a link or an auto-linked domain.
const plain = (v: string): string => v.replace(/[^\w:-]/g, '_').slice(0, 100);

const MAX_REASON = 1_000;

/**
 * A Slack press as a decision (REQ-461 part two, D-1332). The Slack user must be linked to a
 * member who may decide this workflow's approvals; the decision then goes through the same
 * service, transaction and checks as the console's, recorded as that person via Slack.
 */
export function createSlackInteractionService(deps: SlackInteractionDeps): SlackInteractionService {
  const { uow, access } = deps;

  const subject = (c: SlackClick, workflowId: string | null) =>
    `run ${plain(c.runId)} of workflow ${plain(workflowId ?? 'unknown')} at step ${plain(c.nodeId)}`;

  return {
    async press(click, log, trail) {
      const account = { teamId: click.teamId, userId: click.userId };
      const found = await uow.transaction(async (r) => ({
        ok: true as const,
        userId: await r.slackLinks.userFor(account),
        approvalId: await r.approvals.pendingAt(click.runId, click.nodeId),
        history: await r.approvals.listForRun(click.runId),
      }));
      const ctx = { slack_team_id: click.teamId, slack_user_id: click.userId, run_id: click.runId };
      if (found.userId === null) {
        const offer = await deps.links.offer({
          teamId: click.teamId,
          userId: click.userId,
          userName: click.userName,
          teamDomain: click.teamDomain,
        });
        if (!offer.ok) {
          // Slack retries a press that doesn't get its 200, and each retry would mint a code,
          // so a failed offer is answered like any other press.
          log.error({ ...ctx, code: offer.error.code }, 'slack link offer failed');
          return {
            kind: 'private',
            text: 'Relay could not make a link for your Slack account just now. Press again in a minute.',
          };
        }
        log.info(ctx, 'slack press from an unlinked account; link offered');
        const url = `${deps.publicUrl}/console/#/link/slack/${offer.value.code}`;
        return {
          kind: 'private',
          text:
            `Link your Slack account to Relay to decide here: <${url}|link your account>. ` +
            'Sign in, check that it names your Slack account, and confirm. The link works once, for 10 minutes.',
        };
      }
      const member = await access.accessOf(found.userId);
      if (member === null) {
        log.info({ ...ctx, user_id: found.userId }, 'slack press from a non-member; refused');
        return {
          kind: 'private',
          text: 'Your linked Relay account is not a member of this workspace.',
        };
      }
      if ((await deps.mustEnrolTotp?.(found.userId, member.role)) === true) {
        return {
          kind: 'private',
          text: 'Set up two-factor sign-in in Relay before deciding approvals.',
        };
      }
      const workflowId = await access.workflowOf('run', click.runId);
      if (found.approvalId === null) {
        // Decided elsewhere, cancelled, or never here: say where it ended if this gate did.
        const last = found.history.filter((a) => a.nodeId === click.nodeId).at(-1);
        if (last === undefined || last.status === 'pending') {
          return { kind: 'private', text: 'Nothing is waiting for approval here.' };
        }
        const ended =
          last.status === 'closed'
            ? 'closed when the run was cancelled'
            : `${last.status} in Relay`;
        return { kind: 'final', text: `Approval for ${subject(click, workflowId)}: ${ended}.` };
      }
      const actor: Actor = {
        kind: 'session',
        sessionId: `slack:${click.teamId}:${click.userId}`,
        userId: found.userId,
        workspaceId: access.workspaceId,
        role: member.role,
        grants: member.grants,
        caps: member.caps,
      };
      const verdict = decide(actor, 'approvals:decide', {
        workspaceId: access.workspaceId,
        ...(workflowId === null ? {} : { workflowId }),
      });
      if (!verdict.allowed) {
        log.info(
          { ...ctx, user_id: found.userId },
          'slack press without approvals:decide; refused',
        );
        return {
          kind: 'private',
          text: 'Your Relay role does not allow deciding approvals for this workflow.',
        };
      }
      const reason = click.reason?.slice(0, MAX_REASON);
      if (click.action === 'reject' && reason === undefined) {
        return { kind: 'private', text: 'Type a reason in the box, then press Reject.' };
      }
      const decision = click.action === 'approve' ? 'approved' : 'rejected';
      const source: AuditSource = {
        actorType: 'user',
        actorId: found.userId,
        channel: 'api',
        requestId: trail.requestId,
        traceId: trail.traceId,
      };
      const res = await deps.approvals.decide(
        found.approvalId,
        decision,
        { actor, via: 'slack', ...(reason === undefined ? {} : { comment: reason }) },
        log,
        source,
      );
      if (!res.ok) {
        if (res.error.code === 'approval_already_decided' || res.error.code === 'not_found') {
          // A second vote by the same person on an N-of-M gate is refused the same way, but the
          // gate still waits for the others, so their buttons must stay.
          const still = await uow.transaction(async (r) => ({
            ok: true as const,
            approvalId: await r.approvals.pendingAt(click.runId, click.nodeId),
          }));
          if (still.approvalId === found.approvalId) {
            return {
              kind: 'private',
              text: 'You have already voted on this approval; it still needs more votes.',
            };
          }
          return {
            kind: 'final',
            text: `Approval for ${subject(click, workflowId)}: already decided.`,
          };
        }
        if (res.error.code === 'input_invalid' || res.error.code === 'invalid_request') {
          return {
            kind: 'private',
            text: `This approval needs more than a button; decide it in Relay: <${deps.publicUrl}/console/#/approvals|open approvals>.`,
          };
        }
        // Policy, self-approval and role refusals: the service's own words, as the console shows.
        return { kind: 'private', text: slackEscape(res.error.message) };
      }
      if (res.value.approval.status === 'pending') {
        // A vote toward an N-of-M policy: the gate still waits, so the buttons stay.
        return { kind: 'private', text: 'Your vote is recorded; the approval needs more votes.' };
      }
      const verb = decision === 'approved' ? 'Approved' : 'Rejected';
      const why = reason === undefined ? '' : ` Reason: ${slackEscape(reason)}`;
      return {
        kind: 'final',
        text: `${verb} by <@${click.userId}> for ${subject(click, workflowId)}.${why}`,
      };
    },
  };
}
