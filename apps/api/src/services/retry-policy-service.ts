import type {
  AuditRepository,
  NewRetryPolicy,
  RetryPolicyRepository,
  RetryPolicyVersion,
  UnitOfWork,
  WorkflowRepository,
} from '@relay/db';
import { nodeRetryPolicyProblems } from '@relay/engine';
import type { AuditSource } from '../lib/audit-source.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

export interface RetryPolicyRepositories {
  readonly retryPolicies: Pick<RetryPolicyRepository, 'listCurrent' | 'put'>;
  readonly workflows: Pick<WorkflowRepository, 'get'>;
  readonly audit: Pick<AuditRepository, 'append'>;
}

/** What controllers see of a policy; they never import the db package. */
export type RetryPolicyView = RetryPolicyVersion;
export type RetryPolicyInput = NewRetryPolicy;

export interface RetryPolicyService {
  list(workflowId: string): Promise<Result<readonly RetryPolicyVersion[]>>;
  put(
    workflowId: string,
    nodeId: string,
    expected: number,
    policy: NewRetryPolicy,
    actor: string,
    source: AuditSource,
  ): Promise<Result<RetryPolicyVersion>>;
}

// These steps never call out, so they never fail with a code a policy could list; a policy on
// one would look set while doing nothing.
const NO_CALL_TYPES: ReadonlySet<string> = new Set([
  'approval',
  'condition',
  'delay',
  'code',
  'match_input',
  'wait_event',
]);

/** Node retry policies (REQ-584); the worker reads the version each run pinned. */
export function createRetryPolicyService(deps: {
  readonly uow: UnitOfWork<RetryPolicyRepositories>;
}): RetryPolicyService {
  const { uow } = deps;
  const missing = (workflowId: string) => fail('not_found', `Workflow ${workflowId} not found`);
  return {
    list: (workflowId) =>
      uow.transaction(async (repos) =>
        (await repos.workflows.get(workflowId)) === null
          ? missing(workflowId)
          : ok(await repos.retryPolicies.listCurrent(workflowId)),
      ),

    put: (workflowId, nodeId, expected, policy, actor, source) =>
      uow.transaction(async (repos) => {
        const workflow = await repos.workflows.get(workflowId);
        if (workflow === null) return missing(workflowId);
        if (!workflow.definition.nodes.some((n) => n.id === nodeId && !NO_CALL_TYPES.has(n.type)))
          return fail('not_found', `Workflow ${workflowId} has no step ${nodeId} that calls out`);
        // The contract checks the same bounds; this keeps the engine's the one that decides.
        const problems = nodeRetryPolicyProblems(policy);
        if (problems.length > 0) return fail('invalid_request', problems.join('; '));
        const saved = await repos.retryPolicies.put(workflowId, nodeId, expected, policy, actor);
        if (saved === undefined)
          return fail(
            'revision_conflict',
            'The retry policy changed. Read its latest version and retry.',
          );
        await recordAudit(repos.audit, source, {
          area: 'workflows',
          action: 'retry_policy_changed',
          targetType: 'workflow',
          targetId: workflowId,
          summary: {
            node_id: nodeId,
            version: saved.version,
            max_attempts: saved.maxAttempts,
            base_ms: saved.baseMs,
            cap_ms: saved.capMs,
            retry_on: [...saved.retryOn],
          },
        });
        return ok(saved);
      }),
  };
}
