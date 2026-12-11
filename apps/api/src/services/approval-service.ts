import type {
  ApprovalPageQuery,
  ApprovalPolicyRepository,
  ApprovalReceiptRepository,
  ApprovalRepository,
  AuditRepository,
  PageKey,
  ApprovalStatus,
  Decider,
  Decision,
  JobRepository,
  ListedApproval,
  RunRepository,
  RunStatus,
  StepRepository,
  UnitOfWork,
} from '@relay/db';
import { roleOnWorkflow, type Actor } from '../lib/permissions.js';
import type { AuditSource } from '../lib/audit-source.js';
import type { InputChecker } from '../lib/input-check.js';
import {
  jsonBytesUpTo,
  jsonDepthWithin,
  USAGE_EXAMPLE_MAX_BYTES as FORM_MAX_BYTES,
  USAGE_JSON_MAX_DEPTH,
} from '@relay/engine';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { approvalContextSha256, receiptSha256 } from '../lib/approval-receipt.js';
import { fail, ok, type Result } from './result.js';
import { decodePageCursor, encodePageCursor } from '../lib/page-cursor.js';
import type { ApiMetrics } from '../observability/metrics.js';

/** With one demo token there is one decider; the field still exists (AC §4, SAD 7). */
export const DEMO_DECIDER = 'demo-approver';

export type { Decision } from '@relay/db';

/** What controllers see of an approval; they never import the db package. */
export type ApprovalView = ListedApproval;

export interface DecidedApproval {
  readonly approval: ApprovalView;
  /** Where the run stands after this decision: `waiting_approval` until a worker claims it. */
  readonly runStatus: RunStatus;
}

export interface ApprovalPageView {
  readonly approvals: readonly ApprovalView[];
  /** Pass back as `cursor`; null on the last page. */
  readonly nextCursor: string | null;
}

export interface ApprovalPageRequest {
  readonly status?: ApprovalStatus;
  readonly limit: number;
  readonly cursor?: string;
}

export interface ApprovalService {
  list(status: ApprovalStatus | undefined): Promise<Result<readonly ApprovalView[]>>;
  /** One approval by id (REQ-227). */
  get(id: string): Promise<Result<ApprovalView>>;
  /** The keyset-paged list (REQ-225); a cursor only works with the status it was issued for. */
  listPage(req: ApprovalPageRequest): Promise<Result<ApprovalPageView>>;
  decide(
    id: string,
    decision: Decision,
    request: DecisionInput,
    log: Logger,
    source: AuditSource,
  ): Promise<Result<DecidedApproval>>;
  /**
   * Rejects a gate past its policy's wait as the system (REQ-287 part three): the same
   * transaction as a reject, rechecked under the job lock, ending the run as approval_expired.
   */
  expire(id: string, log: Logger, source: AuditSource): Promise<Result<DecidedApproval>>;
}

/** Who is deciding and what they add (REQ-214). */
export interface DecisionInput {
  /** The platform hook's caller; absent means the v1 demo decider. */
  readonly actor?: Actor;
  readonly comment?: string;
  /** Answers to the gate's form (REQ-287 part two); only with approval policies on. */
  readonly form?: Readonly<Record<string, unknown>>;
  /**
   * A Slack or Teams press (REQ-461, REQ-462): `actor` is then the linked Relay user, built as a
   * session is, and the decision is recorded as made from that chat.
   */
  readonly via?: 'slack' | 'teams';
  /**
   * The person confirmed a link from an approval email (REQ-464). They decided in a signed-in
   * session, so the row says `session`; the audit row says where they came from.
   */
  readonly link?: 'email';
  /**
   * The Relay-Context-SHA256 header (REQ-383): the gate's context hash as the caller showed it.
   * Read only with approval receipts on; a different hash refuses the decision.
   */
  readonly contextSha256?: string;
}

/**
 * The decider to record. The demo token is the v1 `demo-approver` with nothing else, so its rows
 * read as v1 did. A key is named by its id. A person is named by their user id, with the role
 * they hold on this workflow: their workspace role, narrowed by a project grant or raised by a
 * workflow grant there (`roleOnWorkflow`).
 */
export function deciderFor(input: DecisionInput, workflowId: string): Decider {
  const { actor } = input;
  const comment = input.comment === undefined ? {} : { comment: input.comment };
  if (actor === undefined || actor.kind === 'demo_token') {
    return { by: DEMO_DECIDER, via: 'demo_token', ...comment };
  }
  if (actor.kind === 'api_key') return { by: actor.keyId, via: 'api_key', ...comment };
  return {
    by: actor.userId,
    via: input.via ?? 'session',
    userId: actor.userId,
    role: roleOnWorkflow(actor, workflowId),
    ...comment,
  };
}

/** Only what the decision touches, so a unit test can fake it (the full set satisfies it). */
export interface ApprovalRepositories {
  readonly approvals: Pick<
    ApprovalRepository,
    'list' | 'listPage' | 'getListed' | 'findRunId' | 'decidePending'
  >;
  readonly jobs: Pick<JobRepository, 'lockForUpdate' | 'markReady' | 'endUnleased'>;
  readonly steps: Pick<StepRepository, 'cancelUnleasedWaits'>;
  readonly runs: Pick<RunRepository, 'load' | 'cancelUnleased'>;
  readonly audit: Pick<AuditRepository, 'append'>;
  /** Read only with RELAY_APPROVAL_RECEIPTS (REQ-383); unit fakes without it leave it out. */
  readonly approvalReceipts?: Pick<ApprovalReceiptRepository, 'tail' | 'append'>;
  /** Present only with RELAY_APPROVAL_POLICIES (REQ-287); absent, every gate is v1's. */
  readonly policies?: Pick<
    ApprovalPolicyRepository,
    | 'pinnedFor'
    | 'castVote'
    | 'listVotes'
    | 'saveAnswer'
    | 'isExpired'
    | 'isEscalated'
    | 'assigneeOf'
  >;
}

type Policy = NonNullable<Awaited<ReturnType<ApprovalPolicyRepository['pinnedFor']>>>;

/**
 * Whether only the escalation lets this decider in (REQ-488): a backup approver who is not also
 * a named one, on a gate past its escalation wait.
 */
const byEscalation = (
  policy: Policy,
  named: readonly string[],
  decider: Decider,
  escalated: boolean,
): boolean =>
  escalated &&
  decider.userId !== undefined &&
  !named.includes(decider.userId) &&
  policy.escalationUserIds.includes(decider.userId);

/**
 * Why a policy refuses this decider before anything is written, or null (REQ-287, REQ-488).
 * `named` is the policy's approvers plus the assignee the run's input names, if any.
 */
function policyRefusal(
  policy: Policy,
  named: readonly string[],
  decider: Decider,
  decision: Decision,
  escalated: boolean,
): string | null {
  // An assignee path restricts the gate even when its member can't be found, so an input that
  // names nobody never opens the gate to everyone.
  if (
    (named.length > 0 || policy.assigneeInputPath !== null) &&
    (decider.userId === undefined || !named.includes(decider.userId)) &&
    !byEscalation(policy, named, decider, escalated)
  )
    return decider.userId !== undefined && policy.escalationUserIds.includes(decider.userId)
      ? "Only this gate's named approvers can decide it until it escalates"
      : "Only this gate's named approvers can decide it";
  // A vote needs a person to count; a key or the demo token has none.
  if (decision === 'approved' && policy.requiredApprovals > 1 && decider.userId === undefined)
    return `This gate needs ${String(policy.requiredApprovals)} approvals from signed-in people`;
  return null;
}

/**
 * The pause writes the pending row and parks the job in one checkpoint, and cancel closes the
 * row in the same transaction that ends the job, so a pending approval always has a parked job.
 * Anything else is a broken invariant: throw, so the transaction rolls back and it's logged.
 */
class ApprovalInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApprovalInvariantError';
  }
}

/** A refusal for a missing or mismatched form, or null when it matches (REQ-287 part two). */
function formProblem(
  check: InputChecker | undefined,
  key: string,
  version: number,
  schema: Readonly<Record<string, unknown>>,
  form: Readonly<Record<string, unknown>> | undefined,
): Result<never> | null {
  if (check === undefined)
    throw new ApprovalInvariantError('a gate has a form but the api has no form check');
  if (form === undefined)
    return fail('input_invalid', 'This approval has a form; send its answers as form', [
      { code: 'input_invalid', path: 'form', message: 'is required' },
    ]);
  // Before the schema, which may leave properties open: the stored answers have a size cap too.
  if (
    jsonBytesUpTo(form, FORM_MAX_BYTES) > FORM_MAX_BYTES ||
    !jsonDepthWithin(form, USAGE_JSON_MAX_DEPTH)
  )
    return fail('input_invalid', 'form is too large', [
      {
        code: 'input_invalid',
        path: 'form',
        message: `must be at most ${String(FORM_MAX_BYTES)} bytes of JSON and ${String(USAGE_JSON_MAX_DEPTH)} levels deep`,
      },
    ]);
  const problems = check.check(key, version, schema, form);
  const [first] = problems;
  return first === undefined
    ? null
    : fail(
        'input_invalid',
        `${first.path} ${first.message} (form of policy version ${String(version)})`,
        problems,
      );
}

/** Who an expiry names as its decider: no token, key or person (REQ-287 part three). */
export const EXPIRY_DECIDER: Decider = { by: 'approval-expiry', via: null };

const CURSOR_LIST = 'approvals';
// The cursor names the status it was issued for; '*' is the unfiltered list.
const ALL = '*';

export function createApprovalService(deps: {
  readonly uow: UnitOfWork<ApprovalRepositories>;
  /** `toApprovalPageKey` from the db package: checks a decoded cursor's parts, null if forged. */
  readonly pageKey: (createdAt: string, id: string) => PageKey | null;
  /** Counts a run a reject ended, after the commit (D-121). */
  readonly metrics?: Pick<ApiMetrics, 'runCancelled'>;
  /** RELAY_NO_SELF_APPROVAL (REQ-214): the person who started a run can't decide its gates. */
  readonly noSelfApproval?: boolean;
  /** Checks a decision's form against its gate's form_schema (REQ-287 part two). */
  readonly formCheck?: InputChecker;
  /** RELAY_APPROVAL_RECEIPTS (REQ-383): check the context header and append a receipt. */
  readonly receipts?: boolean;
}): ApprovalService {
  const { uow } = deps;
  const selfApproval = (decider: Decider, startedBy: string | null | undefined): boolean =>
    deps.noSelfApproval === true && decider.userId !== undefined && startedBy === decider.userId;
  const selfRefused = () =>
    fail('forbidden', 'You started this run, so someone else must decide its approval');
  return {
    list: (status) => uow.transaction(async (repos) => ok(await repos.approvals.list(status))),

    get: (id) =>
      uow.transaction(async (repos) => {
        const approval = await repos.approvals.getListed(id);
        return approval === null ? fail('not_found', `Approval ${id} not found`) : ok(approval);
      }),

    async listPage(req) {
      const tag = req.status ?? ALL;
      let after: PageKey | null = null;
      if (req.cursor !== undefined) {
        const parts = decodePageCursor(CURSOR_LIST, 3, req.cursor);
        after = parts === null ? null : deps.pageKey(parts[0] ?? '', parts[1] ?? '');
        if (after === null) return fail('invalid_request', 'cursor is not one this api issued');
        // Pending pages oldest first and the rest newest first, so another status's cursor
        // would point the wrong way.
        if (parts?.[2] !== tag)
          return fail('invalid_request', 'cursor was issued for a different status');
      }
      const query: ApprovalPageQuery = {
        limit: req.limit,
        ...(req.status === undefined ? {} : { status: req.status }),
        ...(after === null ? {} : { after }),
      };
      return uow.transaction(async (repos) => {
        const page = await repos.approvals.listPage(query);
        return ok({
          approvals: page.approvals,
          nextCursor:
            page.next === null
              ? null
              : encodePageCursor(CURSOR_LIST, [page.next.createdAt, page.next.id, tag]),
        });
      });
    },

    decide: (id, decision, request, log, source) =>
      decideOrExpire(id, decision, request, log, source, false),
    expire: (id, log, source) => decideOrExpire(id, 'rejected', {}, log, source, true),
  };

  async function decideOrExpire(
    id: string,
    decision: Decision,
    request: DecisionInput,
    log: Logger,
    source: AuditSource,
    expiry: boolean,
  ): Promise<Result<DecidedApproval>> {
    const result = await uow.transaction(async (repos): Promise<Result<DecidedApproval>> => {
      // A plain read first, so the job row can be locked before approvals (D-067, SAD 9d).
      const runId = await repos.approvals.findRunId(id);
      if (runId === null) return fail('not_found', `Approval ${id} not found`);
      const job = await repos.jobs.lockForUpdate(runId);
      // A plain read, so the lock order stays jobs, approvals, runs (D-067).
      const before = await repos.runs.load(runId);
      if (before === null) throw new ApprovalInvariantError(`run ${runId} vanished`);
      const decider = expiry ? EXPIRY_DECIDER : deciderFor(request, before.workflowId);
      // Approval receipts (REQ-383): the gate is read once here, under the job lock, so its
      // status can't move; its message never changes after the pause wrote it.
      let listed: ApprovalView | null = null;
      let context: string | null = null;
      const receipts = deps.receipts === true ? repos.approvalReceipts : undefined;
      if (deps.receipts === true && receipts === undefined)
        throw new ApprovalInvariantError('approval receipts are on but the decision has no store');
      if (receipts !== undefined) {
        listed = await repos.approvals.getListed(id);
        if (listed === null) return fail('not_found', `Approval ${id} not found`);
        context = approvalContextSha256(listed);
        // Only a pending gate: a decided one answers approval_already_decided as it always has.
        // Before votes, forms and the decision, so a refusal writes nothing.
        if (
          listed.status === 'pending' &&
          request.contextSha256 !== undefined &&
          request.contextSha256 !== context
        )
          return fail(
            'approval_context_mismatch',
            `Approval ${id} is not the context you were shown; reload it and decide again`,
          );
      }
      const contextAudit =
        context === null
          ? {}
          : { context_sha256: context, context_verified: request.contextSha256 !== undefined };
      // Set when a backup approver decides through the escalation; the audit says so (REQ-488).
      let escalatedDecider = false;
      // Set when the run's input named this decider as the gate's assignee (REQ-488 part three).
      let assignedDecider = false;
      // Only the policy sweep expires a gate, and only with policies on.
      if (expiry && repos.policies === undefined)
        throw new ApprovalInvariantError('an expiry ran without approval policies');
      if (repos.policies !== undefined) {
        // A plain read: every writer of this gate holds the job lock taken above, so the
        // status and the vote count below can't move until this transaction ends.
        const gate = listed ?? (await repos.approvals.getListed(id));
        if (gate === null) return fail('not_found', `Approval ${id} not found`);
        if (gate.status !== 'pending')
          return fail('approval_already_decided', `Approval ${id} is no longer pending`);
        const policy = await repos.policies.pinnedFor(runId, before.workflowId, gate.nodeId);
        // Rechecked here, under the job lock: a decision or a newer reading may have won the race.
        if (expiry && (policy === null || !(await repos.policies.isExpired(id))))
          return fail('invalid_request', `Approval ${id} is not past its wait`);
        const formSchema = policy?.formSchema ?? null;
        const unasked = () => fail('invalid_request', `Approval ${id} has no form to fill in`);
        if (policy === null && request.form !== undefined) return unasked();
        if (policy !== null && !expiry) {
          // The assignee is read from the run's input each time; the input never changes.
          const assignee =
            policy.assigneeInputPath === null
              ? null
              : await repos.policies.assigneeOf(id, policy.assigneeInputPath);
          const named =
            assignee === null || policy.approverUserIds.includes(assignee)
              ? policy.approverUserIds
              : [...policy.approverUserIds, assignee];
          assignedDecider =
            assignee !== null &&
            decider.userId === assignee &&
            !policy.approverUserIds.includes(assignee);
          // Read only when it could matter: a policy with backup approvers, a decider not named.
          escalatedDecider =
            policy.escalationUserIds.length > 0 &&
            decider.userId !== undefined &&
            !named.includes(decider.userId) &&
            policy.escalationUserIds.includes(decider.userId) &&
            (await repos.policies.isEscalated(id));
          const refused = policyRefusal(policy, named, decider, decision, escalatedDecider);
          if (refused !== null) return fail('forbidden', refused);
          if (selfApproval(decider, before.triggeredByUserId)) return selfRefused();
          // Votes rely on the job lock to count, so the same invariant as a decision holds first.
          if (job?.state !== 'parked')
            throw new ApprovalInvariantError(
              `approval ${id} was pending but its job is not parked`,
            );
          // After the refusals, so someone who may not decide hears that, not a form problem.
          if (formSchema === null && request.form !== undefined) return unasked();
          if (formSchema !== null) {
            const refusedForm = formProblem(
              deps.formCheck,
              `${before.workflowId}\u0000${gate.nodeId}`,
              policy.version,
              formSchema,
              request.form,
            );
            if (refusedForm !== null) return refusedForm;
            // Stored before the vote or decision: if either then fails, the rollback takes it too.
            await repos.policies.saveAnswer(id, {
              author: decider.by,
              decision,
              policyVersion: policy.version,
              answers: request.form ?? {},
            });
          }
          if (decision === 'approved' && policy.requiredApprovals > 1 && decider.userId) {
            // deciderFor sets a role with every user id; without one the vote would be stored under
            // a role the decider doesn't hold.
            if (decider.role === undefined)
              throw new ApprovalInvariantError(`decider ${decider.userId} has no role on ${id}`);
            const cast = await repos.policies.castVote(id, {
              userId: decider.userId,
              role: decider.role,
              comment: request.comment ?? null,
            });
            // Deleted since the plain read above, which locks no approval row: a closed gate.
            if (cast === 'gone')
              return fail('approval_already_decided', `Approval ${id} is no longer pending`);
            if (cast === 'repeat')
              return fail('approval_already_decided', `You have already approved ${id}`);
            const votes = (await repos.policies.listVotes(id)).length;
            if (votes < policy.requiredApprovals) {
              await recordAudit(repos.audit, source, {
                area: 'approvals',
                action: 'vote_recorded',
                targetType: 'approval',
                targetId: id,
                summary: {
                  run_id: runId,
                  workflow_id: before.workflowId,
                  node_id: gate.nodeId,
                  policy_version: policy.version,
                  votes,
                  required: policy.requiredApprovals,
                  ...(request.comment === undefined ? {} : { comment: request.comment }),
                  ...(decider.via === 'slack' || decider.via === 'teams'
                    ? { decided_via: decider.via }
                    : {}),
                  ...(request.link === undefined ? {} : { link: request.link }),
                  ...(escalatedDecider ? { escalated: true } : {}),
                  ...(assignedDecider ? { assigned: true } : {}),
                  ...contextAudit,
                },
              });
              log.info(
                { approval_id: id, run_id: runId, votes, required: policy.requiredApprovals },
                'approval vote recorded',
              );
              return ok({ approval: gate, runStatus: before.status });
            }
          }
        }
      }
      const decided = await repos.approvals.decidePending(id, decision, decider);
      if (decided.kind === 'not_pending') {
        return decided.exists
          ? fail('approval_already_decided', `Approval ${id} is no longer pending`)
          : fail('not_found', `Approval ${id} not found`);
      }
      // After the pending check, so a decided gate still answers 409; failing rolls back. It
      // returns before the job invariant below, which the rollback leaves untouched anyway.
      if (selfApproval(decider, before.triggeredByUserId)) return selfRefused();
      // Checked after the decide, so a second click on an approved (ready) job is still a 409.
      // Reject must not end a ready job: one with an open dispatching row needs its re-send.
      if (job?.state !== 'parked') {
        throw new ApprovalInvariantError(`approval ${id} was pending but its job is not parked`);
      }
      if (decision === 'approved') {
        if (!(await repos.jobs.markReady(runId))) {
          throw new ApprovalInvariantError(`approval ${id} was pending but its job is not parked`);
        }
      } else {
        // No worker holds a parked job, so the api ends the run itself (SAD 9d).
        if (!(await repos.jobs.endUnleased(runId))) {
          throw new ApprovalInvariantError(`approval ${id} was pending but its job is not parked`);
        }
        const code = expiry ? 'approval_expired' : 'approval_rejected';
        const message = expiry
          ? `No decision at ${decided.approval.nodeId} before its wait ran out`
          : `Rejected at ${decided.approval.nodeId} by ${decider.by}`;
        await repos.steps.cancelUnleasedWaits(runId, { code, message });
        const ended = await repos.runs.cancelUnleased(runId, {
          code,
          message,
          node_id: decided.approval.nodeId,
        });
        if (!ended) throw new ApprovalInvariantError(`run ${runId} was already terminal`);
      }
      const run = await repos.runs.load(runId);
      if (run === null) throw new ApprovalInvariantError(`run ${runId} vanished`);
      // After runs, so the lock order stays jobs, approvals, runs (D-067). The job lock taken
      // above serializes every decision of this run, so the tail can't move before the insert.
      let receiptAudit = {};
      if (receipts !== undefined && context !== null) {
        const { decidedAt } = decided.approval;
        if (decidedAt === null)
          throw new ApprovalInvariantError(`approval ${id} has no decided_at`);
        const tail = await receipts.tail(runId);
        const fields = {
          runId,
          chainIndex: (tail?.chainIndex ?? 0) + 1,
          prevReceiptSha256: tail?.receiptSha256 ?? null,
          approvalId: id,
          stepSeq: decided.approval.stepSeq,
          contextSha256: context,
          decision,
          decidedBy: decider.by,
          decidedVia: decider.via,
          // The Date pg read back (ms precision); the same value is stored and hashed (D-1762).
          decidedAt,
          contextVerified: request.contextSha256 !== undefined,
        };
        const sealed = { ...fields, receiptSha256: receiptSha256(fields) };
        await receipts.append(sealed);
        receiptAudit = { receipt_sha256: sealed.receiptSha256, chain_index: sealed.chainIndex };
      }
      // Last, after the jobs, approvals, runs locks (D-067). The comment is the decider's own
      // words, already bounded by the contract; it is what a reviewer reads in the log.
      await recordAudit(repos.audit, source, {
        area: 'approvals',
        action: expiry ? 'expired' : decision,
        targetType: 'approval',
        targetId: id,
        summary: {
          run_id: runId,
          workflow_id: run.workflowId,
          node_id: decided.approval.nodeId,
          ...(request.comment === undefined ? {} : { comment: request.comment }),
          // The source's channel is the api; this says the person pressed a Slack or Teams button.
          ...(decider.via === 'slack' || decider.via === 'teams'
            ? { decided_via: decider.via }
            : {}),
          ...(request.link === undefined ? {} : { link: request.link }),
          ...(escalatedDecider ? { escalated: true } : {}),
          ...(assignedDecider ? { assigned: true } : {}),
          // Written in the same transaction as the receipt: the append-only anchor (REQ-383).
          ...contextAudit,
          ...receiptAudit,
          after: { run_status: run.status },
        },
      });
      log.info(
        {
          approval_id: id,
          run_id: runId,
          workflow_id: run.workflowId,
          decision,
          decided_via: decider.via,
          decided_by: decider.by,
        },
        'approval decided',
      );
      return ok({
        approval: { ...decided.approval, workflowId: run.workflowId },
        runStatus: run.status,
      });
    });
    if (result.ok && decision === 'rejected')
      deps.metrics?.runCancelled(expiry ? 'expiry' : 'reject');
    return result;
  }
}
