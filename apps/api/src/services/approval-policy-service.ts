import type {
  ApprovalPolicyRepository,
  ApprovalRepository,
  AuditRepository,
  NewApprovalPolicy,
  StoredApprovalAnswer,
  StoredApprovalPolicy,
  StoredApprovalVote,
  UnitOfWork,
  WorkflowRepository,
} from '@relay/db';
import { compileInputSchema, INPUT_SCHEMA_MAX_BYTES, jsonBytesUpTo } from '@relay/engine';
import type { AuditSource } from '../lib/audit-source.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

export interface ApprovalPolicyRepositories {
  readonly policies: Pick<
    ApprovalPolicyRepository,
    'listCurrent' | 'put' | 'pinnedFor' | 'listVotes' | 'listAnswers' | 'assigneeOf'
  >;
  readonly workflows: Pick<WorkflowRepository, 'get'>;
  readonly approvals: Pick<ApprovalRepository, 'getListed'>;
  readonly audit: Pick<AuditRepository, 'append'>;
}

/** What controllers see of a policy; they never import the db package. */
export type ApprovalPolicyView = StoredApprovalPolicy;

export interface GateVotes {
  readonly policy: StoredApprovalPolicy | null;
  /** The member the run's input names, when the policy has an assignee path (REQ-488). */
  readonly assignee: string | null;
  readonly votes: readonly StoredApprovalVote[];
  readonly answers: readonly StoredApprovalAnswer[];
}

export interface ApprovalPolicyService {
  list(workflowId: string): Promise<Result<readonly StoredApprovalPolicy[]>>;
  put(
    workflowId: string,
    nodeId: string,
    expected: number,
    policy: NewApprovalPolicy,
    actor: string,
    source: AuditSource,
  ): Promise<Result<StoredApprovalPolicy>>;
  votes(approvalId: string): Promise<Result<GateVotes>>;
}

/**
 * Why a form schema can't be stored, or null. The same grammar and size cap as a trigger's
 * input_schema (REQ-620), since both check untrusted bodies in the api.
 */
function formSchemaProblem(schema: Readonly<Record<string, unknown>> | null): string | null {
  if (schema === null) return null;
  if (jsonBytesUpTo(schema, INPUT_SCHEMA_MAX_BYTES) > INPUT_SCHEMA_MAX_BYTES)
    return `form_schema is at most ${String(INPUT_SCHEMA_MAX_BYTES)} bytes of JSON`;
  const compiled = compileInputSchema(schema);
  return compiled.ok ? null : `form_schema: ${compiled.reason}`;
}

/** Approval policies and their votes (REQ-287); the decision itself stays the approval service's. */
export function createApprovalPolicyService(deps: {
  readonly uow: UnitOfWork<ApprovalPolicyRepositories>;
}): ApprovalPolicyService {
  const { uow } = deps;
  const missing = (workflowId: string) => fail('not_found', `Workflow ${workflowId} not found`);
  return {
    list: (workflowId) =>
      uow.transaction(async (repos) =>
        (await repos.workflows.get(workflowId)) === null
          ? missing(workflowId)
          : ok(await repos.policies.listCurrent(workflowId)),
      ),

    put: (workflowId, nodeId, expected, policy, actor, source) =>
      uow.transaction(async (repos) => {
        const workflow = await repos.workflows.get(workflowId);
        if (workflow === null) return missing(workflowId);
        // A policy on a typo or a non-gate node would look set while the real gate still
        // passes on one approve, so only an approval step of the current definition takes one.
        if (!workflow.definition.nodes.some((n) => n.id === nodeId && n.type === 'approval'))
          return fail('not_found', `Workflow ${workflowId} has no approval step ${nodeId}`);
        const formRefusal = formSchemaProblem(policy.formSchema);
        if (formRefusal !== null) return fail('invalid_input_schema', formRefusal);
        const saved = await repos.policies.put(workflowId, nodeId, expected, policy, actor);
        if (saved === undefined)
          return fail(
            'revision_conflict',
            'The approval policy changed. Read its latest version and retry.',
          );
        await recordAudit(repos.audit, source, {
          area: 'approvals',
          action: 'policy_changed',
          targetType: 'workflow',
          targetId: workflowId,
          summary: {
            node_id: nodeId,
            version: saved.version,
            required_approvals: saved.requiredApprovals,
            approver_user_ids: [...saved.approverUserIds],
            has_form: saved.formSchema !== null,
            expires_after_seconds: saved.expiresAfterSeconds,
            escalate_after_seconds: saved.escalateAfterSeconds,
            escalation_user_ids: [...saved.escalationUserIds],
            remind_every_seconds: saved.remindEverySeconds,
            assignee_input_path: saved.assigneeInputPath,
          },
        });
        return ok(saved);
      }),

    votes: (approvalId) =>
      uow.transaction(async (repos) => {
        const gate = await repos.approvals.getListed(approvalId);
        if (gate === null) return fail('not_found', `Approval ${approvalId} not found`);
        const policy = await repos.policies.pinnedFor(gate.runId, gate.workflowId, gate.nodeId);
        return ok({
          policy,
          assignee:
            policy === null || policy.assigneeInputPath === null
              ? null
              : await repos.policies.assigneeOf(approvalId, policy.assigneeInputPath),
          votes: await repos.policies.listVotes(approvalId),
          answers: await repos.policies.listAnswers(approvalId),
        });
      }),
  };
}
