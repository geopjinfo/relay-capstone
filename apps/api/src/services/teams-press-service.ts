import { teamsLineCard, teamsPendingCard, type WorkspaceRole } from '@relay/contract';
import type { ApprovalRepository, TeamsLinkRepository, UnitOfWork } from '@relay/db';
import type { AuditSource, AuthTrail } from '../lib/audit-source.js';
import { decide, type AccessResolver, type Actor } from '../lib/permissions.js';
import type { TeamsVerb } from '../lib/teams-activity.js';
import type { Logger } from '../observability/logger.js';
import type { ApprovalService } from './approval-service.js';
import type { TeamsLinkService } from './teams-link-service.js';

/** One press on Relay's approval card, from an activity whose token was already checked. */
export interface TeamsPress {
  readonly tenantId: string;
  readonly aadObjectId: string;
  readonly userName: string;
  readonly verb: TeamsVerb;
  readonly runId: string;
  readonly nodeId: string;
  /** The card's line as the client sent it back; display only, never trusted. */
  readonly text: string | null;
  readonly reason?: string;
}

/** The Adaptive Card Teams shows in place of the pressed one, to the person who pressed. */
export type TeamsCard = Record<string, unknown>;

export interface TeamsPressService {
  /** `trail` is the activity request's ids, for the decision's audit row. */
  press(press: TeamsPress, log: Logger, trail: AuthTrail): Promise<TeamsCard>;
}

export interface TeamsPressRepositories {
  readonly teamsLinks: Pick<TeamsLinkRepository, 'userFor'>;
  readonly approvals: Pick<ApprovalRepository, 'pendingAt' | 'listForRun'>;
}

export interface TeamsPressDeps {
  readonly uow: UnitOfWork<TeamsPressRepositories>;
  readonly links: Pick<TeamsLinkService, 'offer'>;
  readonly approvals: Pick<ApprovalService, 'decide'>;
  readonly access: AccessResolver;
  /** The console's address, for the link an unlinked person is offered. */
  readonly publicUrl: string;
  /** Whether a person with this role must enrol TOTP before acting, as a session is held. */
  readonly mustEnrolTotp?: (userId: string, role: WorkspaceRole) => Promise<boolean>;
}

// Ids from definitions and runs, kept to plain id characters, so a card can't render markup.
const plain = (v: string): string => v.replace(/[^\w:-]/g, '_').slice(0, 100);

const MAX_REASON = 1_000;

/**
 * A press on the Teams approval card as a decision (REQ-462 part three, D-1358), the way Slack
 * clicks are (D-1332): the Teams user must be linked to a member who may decide this workflow's
 * approvals, and the decision goes through the same service as the console's, recorded as that
 * person via Teams. Every answer is a card: the pending card again with a note while the gate
 * still waits, or the final state once it has ended. A refresh only reads the state.
 */
export function createTeamsPressService(deps: TeamsPressDeps): TeamsPressService {
  const { uow, access } = deps;

  return {
    async press(p, log, trail) {
      const gate = { r: p.runId, n: p.nodeId };
      const workflowId = await access.workflowOf('run', p.runId);
      const subject = `run ${plain(p.runId)} of workflow ${plain(workflowId ?? 'unknown')} at step ${plain(p.nodeId)}`;
      const line = p.text ?? `Approval for ${subject}.`;
      const pending = (note?: string, linkUrl?: string) =>
        teamsPendingCard(line, gate, {
          ...(note === undefined ? {} : { note }),
          ...(linkUrl === undefined ? {} : { linkUrl }),
        });
      const found = await uow.transaction(async (r) => ({
        ok: true as const,
        userId:
          p.verb === 'refresh'
            ? null
            : await r.teamsLinks.userFor({ tenantId: p.tenantId, aadObjectId: p.aadObjectId }),
        approvalId: await r.approvals.pendingAt(p.runId, p.nodeId),
        history: await r.approvals.listForRun(p.runId),
      }));
      const ended = (): TeamsCard | null => {
        // Decided elsewhere, cancelled, or never here: say where it ended if this gate did.
        const last = found.history.filter((a) => a.nodeId === p.nodeId).at(-1);
        if (last === undefined || last.status === 'pending') return null;
        const how =
          last.status === 'closed'
            ? 'closed when the run was cancelled'
            : `${last.status} in Relay`;
        return teamsLineCard(line, `Approval for ${subject}: ${how}.`);
      };
      if (p.verb === 'refresh') {
        if (found.approvalId !== null) return pending();
        return ended() ?? teamsLineCard(line, 'Nothing is waiting for approval here.');
      }

      // An ended gate shows where it ended before anything else, so no answer brings its buttons back.
      if (found.approvalId === null) {
        return ended() ?? teamsLineCard(line, 'Nothing is waiting for approval here.');
      }
      const ctx = { tenant_id: p.tenantId, aad_object_id: p.aadObjectId, run_id: p.runId };
      if (found.userId === null) {
        const offer = await deps.links.offer({
          tenantId: p.tenantId,
          aadObjectId: p.aadObjectId,
          userName: p.userName,
        });
        if (!offer.ok) {
          log.error({ ...ctx, code: offer.error.code }, 'teams link offer failed');
          return pending(
            'Relay could not make a link for your Teams account just now. Press again in a minute.',
          );
        }
        log.info(ctx, 'teams press from an unlinked account; link offered');
        return pending(
          'Link your Teams account to Relay to decide here. Sign in, check that it names your Teams account, and confirm. The link works once, for 10 minutes.',
          `${deps.publicUrl}/console/#/link/teams/${offer.value.code}`,
        );
      }
      const member = await access.accessOf(found.userId);
      if (member === null) {
        log.info({ ...ctx, user_id: found.userId }, 'teams press from a non-member; refused');
        return pending('Your linked Relay account is not a member of this workspace.');
      }
      if ((await deps.mustEnrolTotp?.(found.userId, member.role)) === true) {
        return pending('Set up two-factor sign-in in Relay before deciding approvals.');
      }
      const approvalId = found.approvalId;
      const actor: Actor = {
        kind: 'session',
        sessionId: `teams:${p.tenantId}:${p.aadObjectId}`,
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
          'teams press without approvals:decide; refused',
        );
        return pending('Your Relay role does not allow deciding approvals for this workflow.');
      }
      const reason =
        p.reason === undefined ? undefined : Array.from(p.reason).slice(0, MAX_REASON).join('');
      if (p.verb === 'reject' && reason === undefined) {
        return pending('Type a reason in the box, then press Reject.');
      }
      const decision = p.verb === 'approve' ? 'approved' : 'rejected';
      const source: AuditSource = {
        actorType: 'user',
        actorId: found.userId,
        channel: 'api',
        requestId: trail.requestId,
        traceId: trail.traceId,
      };
      const res = await deps.approvals.decide(
        approvalId,
        decision,
        { actor, via: 'teams', ...(reason === undefined ? {} : { comment: reason }) },
        log,
        source,
      );
      if (!res.ok) {
        if (res.error.code === 'approval_already_decided' || res.error.code === 'not_found') {
          // A second vote by the same person on an N-of-M gate is refused the same way, but the
          // gate still waits for the others, so the buttons must stay.
          const still = await uow.transaction(async (r) => ({
            ok: true as const,
            approvalId: await r.approvals.pendingAt(p.runId, p.nodeId),
          }));
          if (still.approvalId === approvalId) {
            return pending('You have already voted on this approval; it still needs more votes.');
          }
          return teamsLineCard(line, `Approval for ${subject}: already decided.`);
        }
        if (res.error.code === 'input_invalid' || res.error.code === 'invalid_request') {
          return pending(
            `This approval needs more than a button; decide it in Relay at ${deps.publicUrl}/console/#/approvals.`,
          );
        }
        // Policy, self-approval and role refusals: the service's own words, as the console shows.
        return pending(res.error.message);
      }
      if (res.value.approval.status === 'pending') {
        return pending('Your vote is recorded; the approval needs more votes.');
      }
      const verb = decision === 'approved' ? 'Approved' : 'Rejected';
      const who =
        Array.from(p.userName.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim())
          .slice(0, 100)
          .join('')
          .trim() || 'a linked user';
      const why = reason === undefined ? '' : ` Reason: ${reason}`;
      log.info({ ...ctx, user_id: found.userId, decision }, 'teams press decided an approval');
      return teamsLineCard(line, `${verb} by ${who} for ${subject}.${why}`);
    },
  };
}
