import {
  localSlugProblem,
  MEMBER_REMOVAL_UNDO_SECONDS,
  type OrgMemberRemoval,
  type MyOrgs,
  type OrgMember,
  type OrgMembers,
  type OrgMemberUpdate,
  type OrgCreate,
  type OrgUpdate,
  type OrgWorkspace,
  type OrgWorkspaces,
  type SlugCheck,
  type SlugCheckQuery,
  type SwitcherOrg,
  type OrgUsage,
  type UsageMetric,
  type WorkspaceCreate,
} from '@relay/contract';
import type {
  MemberWrite,
  OrgAccess,
  OrgMemberRow,
  OrgPlanRepository,
  OrgRepository,
  OrgUsageRepository,
  OrgUsageTimeoutError,
  OrgWorkspaceRow,
  SpaceWrite,
  UnitOfWork,
} from '@relay/db';
import { DatabaseFailureError, UNLIMITED_PLAN, type PlanLimitKey } from '@relay/engine';
import type { Logger } from '../observability/logger.js';
import { planAdmits, type PlanRepositories, type PlanWarning } from './plan-gate.js';
import type { OrgInviteService } from './org-invite-service.js';
import { fail, ok, type Result } from './result.js';

/** A new workspace, with the plan warning when it leaves the org at 80% or more (REQ-752). */
export type CreatedWorkspace = OrgWorkspace & { readonly planWarning?: PlanWarning };

/**
 * What an org write held to the plan touches: a workspace create (REQ-752, D-2185) or the undo
 * of a member removal (REQ-733, D-2404).
 */
export type PlannedOrgRepos = PlanRepositories & {
  readonly orgs: Pick<OrgRepository, 'createWorkspace' | 'undoRemoval'>;
};

/** What the usage read touches, in one of the org's workspaces (REQ-755). */
export interface OrgUsageRepos {
  readonly plans: Pick<OrgPlanRepository, 'current'>;
  readonly usage: OrgUsageRepository;
}

/** The signed-in person an org route acts for; org routes need no workspace (REQ-730). */
export interface OrgUser {
  readonly id: string;
}

export interface OrgService {
  /** The switcher's list (REQ-731): every org and workspace the user can open. */
  myOrgs(user: OrgUser): Promise<Result<MyOrgs>>;
  /** Live slug availability for the create dialogs (REQ-730). */
  checkSlug(user: OrgUser, query: SlugCheckQuery): Promise<Result<SlugCheck>>;
  /** A new org with a first workspace, owned by the caller; multi mode only (REQ-730). */
  createOrg(user: OrgUser, body: OrgCreate): Promise<Result<SwitcherOrg>>;
  updateOrg(user: OrgUser, orgSlug: string, body: OrgUpdate): Promise<Result<null>>;
  listWorkspaces(user: OrgUser, orgSlug: string): Promise<Result<OrgWorkspaces>>;
  createWorkspace(
    user: OrgUser,
    orgSlug: string,
    body: WorkspaceCreate,
  ): Promise<Result<CreatedWorkspace>>;
  /** Renames, re-slugs, archives or restores a workspace named by its slug. */
  updateWorkspace(
    user: OrgUser,
    orgSlug: string,
    workspaceSlug: string,
    change: { name?: string | undefined; slug?: string | undefined; archived?: boolean },
  ): Promise<Result<null>>;
  /** Members and pending invites, for the org's owners and admins (REQ-733). */
  listMembers(user: OrgUser, orgSlug: string): Promise<Result<OrgMembers>>;
  updateMember(
    user: OrgUser,
    orgSlug: string,
    userId: string,
    change: OrgMemberUpdate,
  ): Promise<Result<OrgMember>>;
  /** Removes a member; naming yourself leaves the org. */
  removeMember(user: OrgUser, orgSlug: string, userId: string): Promise<Result<null>>;
  /** What removing a member would do (REQ-733 part two); also asked by someone leaving. */
  removalImpact(user: OrgUser, orgSlug: string, userId: string): Promise<Result<OrgMemberRemoval>>;
  /** Puts back a member removed in the last 15 minutes, held to the plan's members limit. */
  undoRemoval(user: OrgUser, orgSlug: string, userId: string): Promise<Result<OrgMember>>;
  /** Hands the org to another member; only its owner may. */
  transferOrg(user: OrgUser, orgSlug: string, userId: string): Promise<Result<null>>;
  /** This month's use against the org's plan, for its owners and admins (REQ-755). */
  usage(user: OrgUser, orgSlug: string): Promise<Result<OrgUsage>>;
}

// Each usage line's plan limit (REQ-750).
const USAGE_LIMIT: Record<UsageMetric, PlanLimitKey> = {
  runs: 'runs_per_month',
  steps: 'steps_per_month',
  ai_spend_micros: 'ai_spend_micros_per_month',
  members: 'members',
  workspaces: 'workspaces',
  workflows: 'workflows',
  storage_bytes: 'storage_bytes',
};
// Multi mode's org with no plan row has no limits (REQ-752); the page still names a plan.
const NO_PLAN_KEY = 'none';
// The usage read past its statement timeout (D-2321); services see db errors by type only.
const USAGE_TIMEOUT: OrgUsageTimeoutError['code'] = 'org_usage_timeout';
// A count that ran past its timeout won't be quicker a second later.
const USAGE_RETRY_SECONDS = 30;

/** The usage repository's timeout error, or a plain statement timeout from the plan read. */
function usageTimedOut(err: unknown): boolean {
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    if (e instanceof DatabaseFailureError && e.code === USAGE_TIMEOUT) return true;
    // A statement or lock timeout from the plan read, which isn't the usage repository's.
    if ('code' in e && (e.code === '57014' || e.code === '55P03')) return true;
  }
  return false;
}

// An org the caller isn't in reads as missing, never as forbidden (D-V3-8).
const NO_ORG = 'Organization not found';

const SLUG_TAKEN = 'That address is taken; pick another';
const ADMINS_ONLY = 'Only org owners and admins change workspaces and org settings';
const OWNER_MAKES_TEAM = 'Only the owner can make a personal organization a team';

function workspaceOut(w: OrgWorkspaceRow): OrgWorkspace {
  return {
    id: w.id,
    slug: w.slug,
    name: w.name,
    members: w.members,
    runs_this_period: w.runsThisPeriod,
    archived: w.archived,
    created_at: w.createdAt.toISOString(),
  };
}

// Reserved words pass the contract's pattern, so the api refuses them (and, belt and braces, any
// other local problem) before any write.
const hasSlugProblem = (slug: string | undefined): boolean =>
  slug !== undefined && localSlugProblem(slug) !== null;
const RESERVED = 'That address is reserved; pick another';
const ORG_LIMIT = 'You already own the most organizations one account may (20)';

// The answer for a write that didn't land; `denied` is the caller's to word.
function refused<T>(res: Exclude<SpaceWrite, 'done'>, denied: Result<T>): Result<T> {
  switch (res) {
    case 'slug_taken':
      return fail('slug_taken', SLUG_TAKEN);
    case 'last_active':
      return fail('forbidden', 'An organization keeps at least one active workspace');
    case 'default_workspace':
      return fail('forbidden', "The install's default workspace can't be archived");
    case 'limit':
      return fail('forbidden', ORG_LIMIT);
    case 'denied':
      return denied;
  }
}

const NO_MEMBER = 'Member not found';
const NO_REMOVAL = 'No removal of this member to undo in the last 15 minutes';
const OWNER_ONLY = 'Only the owner hands the organization to someone else';

function memberOut(m: OrgMemberRow): OrgMember {
  return {
    user_id: m.userId,
    email: m.email,
    display_name: m.displayName,
    org_role: m.orgRole,
    workspaces: m.workspaces.map((w) => ({ workspace_id: w.workspaceId, role: w.role })),
    totp_enabled: m.totpEnabled,
    joined_at: m.joinedAt.toISOString(),
  };
}

// The answer for a member change that didn't land; `protected` is worded by the caller.
function memberRefused<T>(res: Exclude<MemberWrite, 'done'>, isProtected: string): Result<T> {
  switch (res) {
    case 'denied':
      return fail('forbidden', ADMINS_ONLY);
    case 'not_member':
      return fail('not_found', NO_MEMBER);
    case 'protected':
      return fail('forbidden', isProtected);
    case 'invalid_workspace':
      return fail('invalid_request', 'Each workspace must belong to this organization, once');
    case 'last_owner':
      return fail('forbidden', 'Every workspace keeps an owner; give it another owner first');
  }
}

function written(res: SpaceWrite, denied: Result<null>): Result<null> {
  return res === 'done' ? ok(null) : refused(res, denied);
}

export function createOrgService(deps: {
  readonly orgs: OrgRepository;
  /** Only a multi-mode install lets people make orgs; single mode has its one. */
  readonly multi: () => boolean;
  readonly newId: (prefix: 'org' | 'ws') => string;
  /**
   * Multi mode (REQ-752, D-2185): a new workspace counts against the org plan's workspaces, and
   * an undone removal against its members (D-2404). The check and the write share one
   * transaction acting in one of the org's workspaces, since the plan and its use are read
   * through that workspace's org.
   */
  readonly planLimits?: {
    readonly uow: (workspaceId: string) => UnitOfWork<PlannedOrgRepos>;
    readonly log: Logger;
  };
  /** The org's open invites for its members page (REQ-732); none when invites aren't wired. */
  readonly invites?: Pick<OrgInviteService, 'pending'>;
  /**
   * The usage page's read (REQ-755), in one of the org's workspaces since the plan and the counts
   * are read through a workspace's org. Without it the route answers not_found.
   */
  readonly usage?: {
    readonly uow: (workspaceId: string) => UnitOfWork<OrgUsageRepos>;
  };
}): OrgService {
  /** The org a slug names for any of its members; a stranger's is missing. */
  async function memberOf(user: OrgUser, orgSlug: string): Promise<Result<OrgAccess>> {
    const org = await deps.orgs.orgBySlug(user.id, orgSlug);
    return org === null ? fail('not_found', NO_ORG) : ok(org);
  }

  /**
   * The org id a person may leave: any org they are in, one reached only through a workspace
   * role included, which the switcher lists but org pages don't open (D-2141).
   */
  async function leavable(user: OrgUser, orgSlug: string): Promise<Result<string>> {
    const org = await deps.orgs.orgBySlug(user.id, orgSlug);
    if (org !== null) return ok(org.orgId);
    const listed = (await deps.orgs.myOrgs(user.id)).find((o) => o.slug === orgSlug);
    return listed === undefined ? fail('not_found', NO_ORG) : ok(listed.orgId);
  }

  async function adminOrgId(user: OrgUser, orgSlug: string): Promise<Result<string>> {
    const org = await adminOf(user, orgSlug);
    return org.ok ? ok(org.value.orgId) : org;
  }

  /** The org a slug names for an owner or admin; a stranger's is missing, a member refused. */
  async function adminOf(user: OrgUser, orgSlug: string): Promise<Result<OrgAccess>> {
    const org = await deps.orgs.orgBySlug(user.id, orgSlug);
    if (org === null) return fail('not_found', NO_ORG);
    if (org.role === 'member') return fail('forbidden', ADMINS_ONLY);
    return ok(org);
  }

  /** Writes the workspace, held to the org plan when plan limits are on. */
  async function createIn(
    user: OrgUser,
    orgId: string,
    write: { id: string; name: string; slug: string },
  ): Promise<Result<PlanWarning | null>> {
    const denied = fail('forbidden', ADMINS_ONLY);
    if (deps.planLimits === undefined) {
      const res = await deps.orgs.createWorkspace(user.id, orgId, write);
      return res === 'done' ? ok(null) : refused(res, denied);
    }
    const { uow, log } = deps.planLimits;
    // Any workspace of the org will do: the plan and the count are the org's.
    const anchor = await deps.orgs.anchorWorkspace(user.id, orgId);
    // adminOf has passed and every org keeps a workspace, so none means a demotion raced this
    // request or the data is broken: a server fault, not a caller to refuse.
    if (anchor === null) return fail('internal_error', 'The org has no workspace to act in');
    return uow(anchor).transaction(async (repos) => {
      const planned = await planAdmits(repos, 'workspaces', log);
      if (!planned.ok) return planned;
      const res = await repos.orgs.createWorkspace(user.id, orgId, write);
      return res === 'done' ? planned : refused(res, denied);
    });
  }

  return {
    async myOrgs(user) {
      const orgs = await deps.orgs.myOrgs(user.id);
      const last = orgs
        .flatMap((org) => org.workspaces.map((w) => ({ org, w })))
        .find(({ w }) => w.lastUsed);
      const lastUsed =
        last === undefined ? null : { org_id: last.org.orgId, workspace_id: last.w.workspaceId };
      const out = orgs.map((org) => ({
        id: org.orgId,
        slug: org.slug,
        name: org.name,
        role: org.role,
        personal: org.personal,
        workspaces: org.workspaces.map((w) => ({
          id: w.workspaceId,
          slug: w.slug,
          name: w.name,
          role: w.role,
          archived: w.archived,
        })),
      }));
      // Orgs come by name; the last used one leads, as the switcher shows it first (REQ-731).
      const lead = lastUsed?.org_id ?? null;
      out.sort((a, b) => Number(b.id === lead) - Number(a.id === lead));
      return ok({ orgs: out, last_used: lastUsed, can_create_org: deps.multi() });
    },

    async checkSlug(user, query) {
      const problem = localSlugProblem(query.slug);
      if (problem !== null) return ok({ slug: query.slug, available: false, reason: problem });
      let taken: boolean;
      if (query.kind === 'org') {
        taken = await deps.orgs.slugTaken(user.id, 'org', query.slug);
      } else {
        const org = await deps.orgs.orgBySlug(user.id, query.org ?? '');
        if (org === null) return fail('not_found', NO_ORG);
        if (org.role === 'member') {
          return fail('forbidden', 'Only org owners and admins create workspaces');
        }
        taken = await deps.orgs.slugTaken(user.id, 'workspace', query.slug, org.orgId);
      }
      return ok({ slug: query.slug, available: !taken, reason: taken ? 'taken' : null });
    },

    async createOrg(user, body) {
      if (!deps.multi()) return fail('forbidden', 'This install has one organization');
      if (hasSlugProblem(body.slug)) return fail('invalid_request', RESERVED);
      const id = deps.newId('org');
      const workspaceId = deps.newId('ws');
      const res = await deps.orgs.createOrg(user.id, {
        id,
        name: body.name,
        slug: body.slug,
        workspaceId,
      });
      // denied: the session's user row is gone.
      if (res !== 'done') return refused(res, fail('unauthorized', 'Sign in again'));
      return ok({
        id,
        slug: body.slug,
        name: body.name,
        role: 'owner',
        personal: false,
        workspaces: [
          {
            id: workspaceId,
            slug: 'default',
            name: 'Default workspace',
            role: 'owner',
            archived: false,
          },
        ],
      });
    },

    async updateOrg(user, orgSlug, body) {
      if (hasSlugProblem(body.slug)) return fail('invalid_request', RESERVED);
      const org = await adminOf(user, orgSlug);
      if (!org.ok) return org;
      if (body.personal === false) {
        if (org.value.role !== 'owner') return fail('forbidden', OWNER_MAKES_TEAM);
        if (!org.value.personal && body.name === undefined && body.slug === undefined) {
          return fail('invalid_request', 'change at least one field');
        }
      }
      const res = await deps.orgs.updateOrg(user.id, org.value.orgId, body);
      return written(res, fail('forbidden', ADMINS_ONLY));
    },

    async listWorkspaces(user, orgSlug) {
      const org = await deps.orgs.orgBySlug(user.id, orgSlug);
      if (org === null) return fail('not_found', NO_ORG);
      const rows = await deps.orgs.workspaces(user.id, org.orgId);
      return ok({ workspaces: rows.map(workspaceOut) });
    },

    async createWorkspace(user, orgSlug, body) {
      if (hasSlugProblem(body.slug)) return fail('invalid_request', RESERVED);
      const org = await adminOf(user, orgSlug);
      if (!org.ok) return org;
      const id = deps.newId('ws');
      const orgId = org.value.orgId;
      const write = { id, name: body.name, slug: body.slug };
      const made = await createIn(user, orgId, write);
      if (!made.ok) return made;
      // Built from what was written rather than re-read, so a demotion right after the insert
      // can't turn a made workspace into a 404.
      const workspace: OrgWorkspace = {
        id,
        slug: body.slug,
        name: body.name,
        members: 1,
        runs_this_period: 0,
        archived: false,
        created_at: new Date().toISOString(),
      };
      return ok(made.value === null ? workspace : { ...workspace, planWarning: made.value });
    },

    async updateWorkspace(user, orgSlug, workspaceSlug, change) {
      if (hasSlugProblem(change.slug)) return fail('invalid_request', RESERVED);
      const org = await adminOf(user, orgSlug);
      if (!org.ok) return org;
      const res = await deps.orgs.updateWorkspace(user.id, org.value.orgId, workspaceSlug, change);
      return written(res, fail('not_found', 'Workspace not found'));
    },

    async listMembers(user, orgSlug) {
      const org = await adminOf(user, orgSlug);
      if (!org.ok) return org;
      const rows = await deps.orgs.members(user.id, org.value.orgId);
      const invites = (await deps.invites?.pending(user, org.value.orgId)) ?? [];
      return ok({ current_user_id: user.id, members: rows.map(memberOut), invites });
    },

    async updateMember(user, orgSlug, userId, change) {
      const org = await adminOf(user, orgSlug);
      if (!org.ok) return org;
      const res = await deps.orgs.updateMember(user.id, org.value.orgId, userId, {
        orgRole: change.org_role,
        workspaces: change.workspaces?.map((w) => ({ workspaceId: w.workspace_id, role: w.role })),
      });
      if (res !== 'done') {
        return memberRefused(
          res,
          "The owner's role changes only by a transfer, and your own only by someone else",
        );
      }
      const now = (await deps.orgs.members(user.id, org.value.orgId)).find(
        (m) => m.userId === userId,
      );
      // Removed or demoted in the moment since; the change itself landed.
      if (now === undefined) return fail('not_found', NO_MEMBER);
      return ok(memberOut(now));
    },

    async removeMember(user, orgSlug, userId) {
      const leaving = userId === user.id;
      // Anyone may leave; removing someone else needs an owner or admin.
      const orgId = leaving ? await leavable(user, orgSlug) : await adminOrgId(user, orgSlug);
      if (!orgId.ok) return orgId;
      const res = await deps.orgs.removeMember(user.id, orgId.value, userId);
      if (res === 'done') return ok(null);
      return memberRefused(
        res,
        leaving
          ? 'The owner hands the organization to someone else before leaving'
          : "The owner can't be removed; they hand the organization on first",
      );
    },

    async removalImpact(user, orgSlug, userId) {
      const leaving = userId === user.id;
      const orgId = leaving ? await leavable(user, orgSlug) : await adminOrgId(user, orgSlug);
      if (!orgId.ok) return orgId;
      const impact = await deps.orgs.removalImpact(user.id, orgId.value, userId);
      // The role went between the org lookup and this read.
      if (impact === 'denied') return fail('forbidden', ADMINS_ONLY);
      if (impact.blocked === 'not_member') return fail('not_found', NO_MEMBER);
      return ok({
        user_id: userId,
        blocked: impact.blocked,
        api_keys: impact.apiKeys,
        approvals: {
          named: impact.approvalsNamed,
          stalled: impact.approvalsStalled,
          voted: impact.approvalsVoted,
        },
        undo_seconds: MEMBER_REMOVAL_UNDO_SECONDS,
      });
    },

    async undoRemoval(user, orgSlug, userId) {
      const org = await adminOf(user, orgSlug);
      if (!org.ok) return org;
      const orgId = org.value.orgId;
      const undo = async (repos: Pick<OrgRepository, 'undoRemoval'>): Promise<Result<null>> => {
        const res = await repos.undoRemoval(user.id, orgId, userId);
        switch (res) {
          case 'done':
            return ok(null);
          case 'denied':
            return fail('forbidden', ADMINS_ONLY);
          case 'not_found':
            return fail('not_found', NO_REMOVAL);
          case 'already_member':
            return fail('already_member', 'They are back in this organization already');
        }
      };
      let done: Result<null>;
      if (deps.planLimits === undefined) {
        done = await undo(deps.orgs);
      } else {
        const { uow, log } = deps.planLimits;
        const anchor = await deps.orgs.anchorWorkspace(user.id, orgId);
        if (anchor === null) return fail('internal_error', 'The org has no workspace to act in');
        // Their seat may have been given to someone else since, so it is counted again, before
        // the undo writes. The undo's own refusal comes first, so nothing to undo is never
        // answered as a full plan; both roll back the transaction.
        done = await uow(anchor).transaction(async (repos) => {
          const planned = await planAdmits(repos, 'members', log);
          const res = await undo(repos.orgs);
          if (!res.ok) return res;
          return planned.ok ? res : planned;
        });
      }
      if (!done.ok) return done;
      const back = (await deps.orgs.members(user.id, orgId)).find((m) => m.userId === userId);
      if (back === undefined) return fail('not_found', NO_MEMBER);
      return ok(memberOut(back));
    },

    async transferOrg(user, orgSlug, userId) {
      const org = await memberOf(user, orgSlug);
      if (!org.ok) return org;
      if (org.value.role !== 'owner') {
        return fail('forbidden', OWNER_ONLY);
      }
      const res = await deps.orgs.transferOrg(user.id, org.value.orgId, userId);
      if (res === 'done') return ok(null);
      if (res === 'protected') return fail('invalid_request', 'You already own this organization');
      // denied here means someone moved ownership on while this ran.
      if (res === 'denied') return fail('forbidden', OWNER_ONLY);
      return memberRefused(res, OWNER_ONLY);
    },

    async usage(user, orgSlug) {
      const org = await deps.orgs.orgBySlug(user.id, orgSlug);
      if (org === null) return fail('not_found', NO_ORG);
      if (org.role === 'member') {
        return fail('forbidden', "Only org owners and admins see the organization's usage");
      }
      if (deps.usage === undefined) return fail('not_found', 'This api has no usage page');
      const anchor = await deps.orgs.anchorWorkspace(user.id, org.orgId);
      // As for a workspace create: the role check passed and every org keeps a workspace.
      if (anchor === null) return fail('internal_error', 'The org has no workspace to act in');
      const multi = deps.multi();
      // The timeout is caught outside the transaction, so the aborted one rolls back first.
      try {
        return await deps.usage.uow(anchor).transaction(async (repos) => {
          // Every read below runs under the usage timeout, the plan's too (D-2321).
          await repos.usage.bound();
          // Single mode never reads the plan, as it is never held to one (REQ-752).
          const plan = multi ? await repos.plans.current() : UNLIMITED_PLAN;
          // The plan's AI limit caps the operator's key (D-2261); single mode has no operator.
          const counts = await repos.usage.usage(
            user.id,
            multi ? 'ai_operator_spend_micros' : 'ai_spend_micros',
          );
          const period = await repos.usage.period();
          return ok({
            plan: plan?.planKey ?? NO_PLAN_KEY,
            period_start: period.start.toISOString(),
            period_end: period.end.toISOString(),
            counted_at: period.countedAt?.toISOString() ?? null,
            lines: counts.map((c) => ({
              metric: c.metric,
              used: c.used,
              limit: plan?.limits[USAGE_LIMIT[c.metric]] ?? null,
              by_workspace: c.byWorkspace.map((w) => ({
                workspace_id: w.workspaceId,
                used: w.used,
              })),
            })),
          });
        });
      } catch (err) {
        if (!usageTimedOut(err)) throw err;
        const busy: Result<OrgUsage> = {
          ok: false,
          error: {
            code: 'database_busy',
            message: "Counting the organization's usage took too long; try again shortly",
            retryAfterSeconds: USAGE_RETRY_SECONDS,
          },
        };
        return busy;
      }
    },
  };
}
