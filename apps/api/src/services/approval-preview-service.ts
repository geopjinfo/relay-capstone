import type {
  AccessRepository,
  ApprovalPolicyRepository,
  MembersRepository,
  MemberStatus,
  UnitOfWork,
  WorkflowRepository,
  WorkspaceRole,
} from '@relay/db';
import { roleAllows, roleOnWorkflow } from '../lib/permissions.js';
import { fail, ok, type Result } from './result.js';

export interface ApprovalPreviewRepositories {
  readonly workflows: Pick<WorkflowRepository, 'get'>;
  readonly policies: Pick<ApprovalPolicyRepository, 'listCurrent'>;
  readonly members: Pick<MembersRepository, 'statuses' | 'mightDecide' | 'memberByEmail'>;
  readonly access: Pick<AccessRepository, 'accessOf'>;
}

export type PreviewSource = 'named' | 'assignee' | 'member' | 'escalation';
export type PreviewExclusion = 'not_member' | 'disabled' | 'role' | 'self_approval';

export interface PreviewPerson {
  readonly userId: string;
  readonly email: string | null;
  readonly role: WorkspaceRole | null;
  readonly source: PreviewSource;
  readonly excluded: PreviewExclusion | null;
}

export interface ApprovalPreviewView {
  readonly workflowId: string;
  readonly nodeId: string;
  readonly policyVersion: number | null;
  readonly requiredApprovals: number;
  readonly assignee: {
    readonly path: string;
    readonly value: string | null;
    readonly userId: string | null;
  } | null;
  readonly people: readonly PreviewPerson[];
  readonly canDecide: number;
  readonly enough: boolean;
  readonly truncated: boolean;
}

export interface ApprovalPreviewQuery {
  readonly input?: Readonly<Record<string, unknown>>;
  readonly startedByUserId?: string;
}

export interface ApprovalPreviewService {
  preview(
    workflowId: string,
    nodeId: string,
    query: ApprovalPreviewQuery,
  ): Promise<Result<ApprovalPreviewView>>;
}

/**
 * The text at a dot path in a sample input, read the way the decision reads the run's input
 * (`#>>` over keys and array indexes); only a JSON string names someone.
 */
export function textAt(input: unknown, path: string): string | null {
  let at: unknown = input;
  for (const key of path.split('.')) {
    if (Array.isArray(at)) {
      // jsonb path steps read a digit key as an array index; anything else misses.
      if (!/^\d+$/.test(key)) return null;
      at = at[Number(key)];
    } else if (typeof at === 'object' && at !== null && Object.hasOwn(at, key)) {
      at = Object.getOwnPropertyDescriptor(at, key)?.value;
    } else {
      return null;
    }
  }
  return typeof at === 'string' ? at : null;
}

const ORDER: Readonly<Record<PreviewSource, number>> = {
  named: 0,
  assignee: 1,
  member: 2,
  escalation: 3,
};

/**
 * Who a gate would ask if a run reached it now (REQ-439, D-1578): the newest policy version, the
 * assignee a sample input names, and each person's role on the workflow after grants and caps,
 * with the reason anyone could not decide. Writes nothing.
 */
export function createApprovalPreviewService(deps: {
  readonly uow: UnitOfWork<ApprovalPreviewRepositories>;
  readonly noSelfApproval: boolean;
  /** At most this many people; a workspace past it is `truncated`. */
  readonly maxPeople: number;
}): ApprovalPreviewService {
  return {
    preview: (workflowId, nodeId, query) =>
      deps.uow.transaction(async ({ workflows, policies, members, access }) => {
        const workflow = await workflows.get(workflowId);
        if (workflow === null) return fail('not_found', `Workflow ${workflowId} not found`);
        if (!workflow.definition.nodes.some((n) => n.id === nodeId && n.type === 'approval'))
          return fail('not_found', `Workflow ${workflowId} has no approval step ${nodeId}`);
        const policy =
          (await policies.listCurrent(workflowId)).find((p) => p.nodeId === nodeId) ?? null;
        const named = policy?.approverUserIds ?? [];
        const path = policy?.assigneeInputPath ?? null;

        let assignee: ApprovalPreviewView['assignee'] = null;
        let assigneeId: string | null = null;
        if (path !== null && query.input !== undefined) {
          const value = textAt(query.input, path);
          const found =
            value === null ? undefined : await members.memberByEmail(value.toLowerCase());
          assigneeId = found?.user_id ?? null;
          assignee = { path, value, userId: assigneeId };
        }

        // The decision's rule: named approvers or an assignee path restrict the gate to them.
        const restricted = named.length > 0 || path !== null;
        const sources = new Map<string, PreviewSource>();
        if (restricted) {
          for (const id of named) sources.set(id, 'named');
          if (assigneeId !== null && !sources.has(assigneeId)) sources.set(assigneeId, 'assignee');
          for (const id of policy?.escalationUserIds ?? [])
            if (!sources.has(id)) sources.set(id, 'escalation');
        }
        const ids = restricted ? [...sources.keys()] : null;
        // One past the cap tells a full page from a cut one. Unrestricted, only members who
        // might decide are read, so the cap never spends itself on viewers.
        const rows =
          ids === null
            ? await members.mightDecide(workflowId, deps.maxPeople + 1)
            : await members.statuses(ids, deps.maxPeople + 1);
        const truncated = rows.length > deps.maxPeople;
        const byId = new Map<string, MemberStatus>(
          rows.slice(0, deps.maxPeople).map((r) => [r.user_id, r]),
        );

        const people: PreviewPerson[] = [];
        const consider = async (userId: string, source: PreviewSource) => {
          const status = byId.get(userId);
          if (status === undefined) {
            people.push({ userId, email: null, role: null, source, excluded: 'not_member' });
            return;
          }
          const held = await access.accessOf(userId);
          const role =
            held === null
              ? null
              : roleOnWorkflow(
                  {
                    kind: 'session',
                    sessionId: 'preview',
                    userId,
                    workspaceId: 'preview',
                    role: held.role,
                    grants: held.grants,
                    caps: held.caps,
                  },
                  workflowId,
                );
          const excluded: PreviewExclusion | null = status.disabled
            ? 'disabled'
            : role === null || !roleAllows(role, 'approvals:decide')
              ? 'role'
              : deps.noSelfApproval && query.startedByUserId === userId
                ? 'self_approval'
                : null;
          // With no names, the gate asks whoever may decide; the rest aren't asked at all.
          if (source === 'member' && excluded !== null && excluded !== 'self_approval') return;
          people.push({ userId, email: status.email, role, source, excluded });
        };
        if (ids === null) {
          for (const id of byId.keys()) await consider(id, 'member');
        } else {
          for (const [id, source] of sources) await consider(id, source);
        }
        people.sort(
          (a, b) =>
            ORDER[a.source] - ORDER[b.source] ||
            (a.email ?? '').localeCompare(b.email ?? '', 'en') ||
            (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0),
        );
        const requiredApprovals = policy?.requiredApprovals ?? 1;
        const canDecide = people.filter(
          (p) => p.excluded === null && p.source !== 'escalation',
        ).length;
        return ok({
          workflowId,
          nodeId,
          policyVersion: policy?.version ?? null,
          requiredApprovals,
          assignee,
          people,
          canDecide,
          // Past the cap there are more people who might decide than were counted.
          enough: canDecide >= requiredApprovals || truncated,
          truncated,
        });
      }),
  };
}
