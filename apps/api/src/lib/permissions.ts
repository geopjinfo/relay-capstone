import type {
  ApiKeyScope,
  GrantRole,
  OrgRole,
  ProjectGrantRole,
  WorkspaceRole,
} from '@relay/contract';

/**
 * Everything a platform route can do (REQ-213). A route names one action; `can` is the only
 * place that says who may do it. `workflows:write` on the workspace is creating a workflow (and
 * compiling one); on a workflow it is changing that workflow.
 */
export const ACTIONS = [
  'flags:read',
  'features:read',
  'hierarchy:read',
  'hierarchy:manage',
  'workflows:read',
  'workflows:write',
  'workflows:publish',
  'runs:read',
  'runs:trigger',
  'runs:cancel',
  'approvals:read',
  'approvals:decide',
  'keys:manage',
  'secrets:manage',
  'webhooks:manage',
  'audit:read',
  'ai:read',
  'provider_connections:manage',
  'ai:manage',
  'ai:simulate',
  'data:manage',
  'settings:manage',
  'members:manage',
  'setup:read',
  'setup:manage',
  'health:read',
  'client_errors:report',
  'slack:link',
  'teams:link',
  'billing:manage',
] as const;
export type Action = (typeof ACTIONS)[number];

/** What an action is done to: a workspace, or one workflow in it (its runs and approvals). */
export interface Resource {
  readonly workspaceId: string;
  readonly workflowId?: string;
}

/** Who made a platform request; set by the platform hook. */
export type Actor =
  | { readonly kind: 'demo_token' }
  | {
      readonly kind: 'api_key';
      readonly keyId: string;
      readonly workspaceId: string;
      readonly scopes: readonly ApiKeyScope[];
    }
  | {
      readonly kind: 'session';
      readonly sessionId: string;
      readonly userId: string;
      readonly workspaceId: string;
      readonly role: WorkspaceRole;
      /** Workflow id to the role a per-workflow grant gives there. */
      readonly grants: ReadonlyMap<string, GrantRole>;
      /** Workflow id to the most a project grant above it allows there (REQ-451). */
      readonly caps: ReadonlyMap<string, ProjectGrantRole>;
    };

/** Any valid key may do it; only read-only platform metadata. */
export const ANY_KEY = 'any_key' as const;
/** No key may do it, whatever its scopes: a key that could mint keys could mint every scope. */
export const NO_KEY = 'no_key' as const;
export type KeyScope = ApiKeyScope | typeof ANY_KEY | typeof NO_KEY;

/** The scope a key needs for each action (REQ-212, D-283); unchanged by roles. */
export const KEY_SCOPE: Readonly<Record<Action, KeyScope>> = {
  'flags:read': ANY_KEY,
  'features:read': NO_KEY,
  'hierarchy:read': NO_KEY,
  'hierarchy:manage': NO_KEY,
  'workflows:read': 'workflows:read',
  'workflows:write': 'workflows:write',
  'workflows:publish': 'workflows:write',
  'runs:read': 'runs:read',
  'runs:trigger': 'runs:write',
  'runs:cancel': 'runs:write',
  'approvals:read': 'approvals:read',
  'approvals:decide': 'approvals:decide',
  'keys:manage': NO_KEY,
  // Like key management: a key that could rewrite secrets could redirect every workflow call.
  'secrets:manage': NO_KEY,
  // A key that could add an endpoint could copy every run event out of the workspace.
  'webhooks:manage': NO_KEY,
  // The trail names every actor and key; a leaked key must not be able to map the workspace.
  'audit:read': NO_KEY,
  // Call metadata spans every workflow's runs and costs; a person reads it in the console.
  'ai:read': NO_KEY,
  'provider_connections:manage': NO_KEY,
  // Capture and call text hold every prompt the workspace sent; a leaked key must not turn it on
  // or read it (REQ-424).
  'ai:manage': NO_KEY,
  // A live simulation spends the workspace's run key on the real model (REQ-338): a person in the
  // builder runs it, never a key.
  'ai:simulate': NO_KEY,
  // Retention deletes runs for good (REQ-267): a person decides it, never a key.
  'data:manage': NO_KEY,
  'settings:manage': 'settings:manage',
  'members:manage': NO_KEY,
  'setup:read': NO_KEY,
  'setup:manage': NO_KEY,
  // An ops key (monitoring, relay doctor) may read it: counts and versions, no workspace data.
  'health:read': 'settings:manage',
  // A key is no browser: only the console reports its own errors (REQ-474).
  'client_errors:report': NO_KEY,
  // A key is no person, so it has no Slack account to link (REQ-461).
  'slack:link': NO_KEY,
  'teams:link': NO_KEY,
  // Paying is a person's decision, so no key may start it (REQ-771).
  'billing:manage': NO_KEY,
};

// Each role holds every right of the roles below it, so one rank per role is the whole matrix.
const RANK: Readonly<Record<WorkspaceRole, number>> = {
  viewer: 0,
  approver: 1,
  editor: 2,
  admin: 3,
  owner: 4,
};

/** The lowest workspace role that may do each action (REQ-213, D-291). */
export const MIN_ROLE: Readonly<Record<Action, WorkspaceRole>> = {
  'flags:read': 'viewer',
  'features:read': 'viewer',
  'hierarchy:read': 'viewer',
  'hierarchy:manage': 'admin',
  'workflows:read': 'viewer',
  'runs:read': 'viewer',
  'approvals:read': 'viewer',
  'ai:read': 'viewer',
  'provider_connections:manage': 'admin',
  'approvals:decide': 'approver',
  'workflows:write': 'editor',
  'workflows:publish': 'editor',
  'runs:trigger': 'editor',
  'runs:cancel': 'editor',
  'keys:manage': 'admin',
  'secrets:manage': 'admin',
  'webhooks:manage': 'admin',
  'audit:read': 'admin',
  'ai:manage': 'admin',
  'ai:simulate': 'editor',
  'data:manage': 'admin',
  'settings:manage': 'admin',
  'members:manage': 'admin',
  'setup:read': 'viewer',
  'setup:manage': 'owner',
  'health:read': 'admin',
  'client_errors:report': 'viewer',
  // Any member links their own account; the decision itself checks approvals:decide.
  'slack:link': 'viewer',
  'teams:link': 'viewer',
  // Multi mode also needs the org owner role; checked in the session prehandler (D-2664).
  'billing:manage': 'owner',
};

/** The higher of two roles, for the role a person holds on a workflow with a grant there. */
export function higherRole(a: WorkspaceRole, b: WorkspaceRole | undefined): WorkspaceRole {
  return b !== undefined && RANK[b] > RANK[a] ? b : a;
}

type Session = Extract<Actor, { kind: 'session' }>;

/**
 * The role a session holds on one workflow (REQ-213, REQ-451, D-1183): its workspace role,
 * lowered to a project grant's cap above the workflow, then raised by a grant on the workflow
 * itself, the more specific of the two. Admins and owners are never capped: they manage grants.
 */
export function roleOnWorkflow(actor: Session, workflowId: string): WorkspaceRole {
  const cap = actor.caps.get(workflowId);
  const capped =
    cap !== undefined && RANK[actor.role] < RANK.admin && RANK[cap] < RANK[actor.role]
      ? cap
      : actor.role;
  return higherRole(capped, actor.grants.get(workflowId));
}

/** Whether some project grant could stop this session doing `action` somewhere. */
export function capCouldDeny(actor: Actor, action: Action): boolean {
  if (actor.kind !== 'session' || RANK[actor.role] >= RANK.admin) return false;
  for (const cap of actor.caps.values()) if (!roleAllows(cap, action)) return true;
  return false;
}

export function roleAllows(role: WorkspaceRole, action: Action): boolean {
  return RANK[role] >= RANK[MIN_ROLE[action]];
}

/** Why `decide` refused, so the 403 can say what is missing without a second rule set. */
export type Denial =
  | { readonly reason: 'other_workspace' }
  | { readonly reason: 'no_key_route' }
  | { readonly reason: 'missing_scope'; readonly scope: ApiKeyScope }
  | { readonly reason: 'role'; readonly role: WorkspaceRole };

export type Decision = { readonly allowed: true } | ({ readonly allowed: false } & Denial);

const ALLOWED: Decision = { allowed: true };

export function denialMessage(verdict: Denial, action: Action): string {
  switch (verdict.reason) {
    case 'other_workspace':
      return "This API key's workspace is not served by this api yet";
    case 'no_key_route':
      return 'API keys can not call this route';
    case 'missing_scope':
      return `This API key lacks the ${verdict.scope} scope`;
    case 'role':
      return `The ${verdict.role} role does not allow ${action}`;
  }
}

/**
 * The permission check (REQ-213). The demo token keeps its v1 reach. A key is held to its
 * workspace and its scopes. A session is held to its workspace and its role there; on one
 * workflow its role is `roleOnWorkflow`, which project grants can lower and workflow grants raise.
 */
export function decide(actor: Actor, action: Action, resource: Resource): Decision {
  if (actor.kind === 'demo_token') return ALLOWED;
  if (actor.workspaceId !== resource.workspaceId)
    return { allowed: false, reason: 'other_workspace' };
  if (actor.kind === 'api_key') {
    const scope = KEY_SCOPE[action];
    if (scope === ANY_KEY) return ALLOWED;
    if (scope === NO_KEY) return { allowed: false, reason: 'no_key_route' };
    return actor.scopes.includes(scope)
      ? ALLOWED
      : { allowed: false, reason: 'missing_scope', scope };
  }
  const role =
    resource.workflowId === undefined ? actor.role : roleOnWorkflow(actor, resource.workflowId);
  return roleAllows(role, action) ? ALLOWED : { allowed: false, reason: 'role', role };
}

/** `decide`, when only the answer matters. */
export function can(actor: Actor, action: Action, resource: Resource): boolean {
  return decide(actor, action, resource).allowed;
}

/** Whether some grant of the session could allow `action` on its workflow, so it's worth finding. */
export function grantCouldAllow(actor: Actor, action: Action): boolean {
  if (actor.kind !== 'session') return false;
  for (const role of actor.grants.values()) if (roleAllows(role, action)) return true;
  return false;
}

/** A member's role and grants, as the hook needs them. */
export interface MemberAccess {
  readonly role: WorkspaceRole;
  readonly grants: ReadonlyMap<string, GrantRole>;
  readonly caps: ReadonlyMap<string, ProjectGrantRole>;
}

/** What the platform hook reads to check a session (REQ-213); the access service implements it. */
export interface AccessResolver {
  /** The workspace this api serves; every session acts in it until per-request resolution. */
  readonly workspaceId: string;
  /** The user's role and grants there, read on every request; null for a non-member. */
  accessOf(userId: string): Promise<MemberAccess | null>;
  /**
   * The user's org role for that workspace, read on every request; null for a non-member. Only
   * multi-mode billing reads it, and a resolver without it is refused there.
   */
  orgRoleOf?(userId: string): Promise<OrgRole | null>;
  /** The workflow a run or an approval belongs to; null when there is none. */
  workflowOf(kind: 'run' | 'approval', id: string): Promise<string | null>;
}
