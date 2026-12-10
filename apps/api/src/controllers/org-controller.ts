import type {
  ErrorBody,
  InvitePreview,
  MyOrgs,
  OrgCreate,
  OrgInvite,
  OrgInviteCreate,
  OrgMember,
  OrgMembers,
  OrgMemberRemoval,
  OrgMemberUpdate,
  OrgUpdate,
  OrgUsage,
  OrgWorkspace,
  OrgWorkspaces,
  SlugCheck,
  SlugCheckQuery,
  SwitcherOrg,
  WorkspaceCreate,
  WorkspaceUpdate,
} from '@relay/contract';
import type { LoginService } from '../services/login-service.js';
import type { OrgInviteService } from '../services/org-invite-service.js';
import type { OrgService, OrgUser } from '../services/org-service.js';
import { planWarningHeader } from '../services/plan-gate.js';
import type { Result } from '../services/result.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

// The answers name the caller's orgs: private to them, never kept by a shared cache.
const PRIVATE = { 'cache-control': 'private, no-store' };

export interface OrgController {
  myOrgs(token: string | null): Promise<HttpResult<MyOrgs | ErrorBody>>;
  checkSlug(
    token: string | null,
    query: SlugCheckQuery,
  ): Promise<HttpResult<SlugCheck | ErrorBody>>;
  createOrg(token: string | null, body: OrgCreate): Promise<HttpResult<SwitcherOrg | ErrorBody>>;
  updateOrg(
    token: string | null,
    orgSlug: string,
    body: OrgUpdate,
  ): Promise<HttpResult<null | ErrorBody>>;
  listWorkspaces(
    token: string | null,
    orgSlug: string,
  ): Promise<HttpResult<OrgWorkspaces | ErrorBody>>;
  createWorkspace(
    token: string | null,
    orgSlug: string,
    body: WorkspaceCreate,
  ): Promise<HttpResult<OrgWorkspace | ErrorBody>>;
  updateWorkspace(
    token: string | null,
    orgSlug: string,
    workspaceSlug: string,
    body: WorkspaceUpdate | { archived: boolean },
  ): Promise<HttpResult<null | ErrorBody>>;
  listMembers(token: string | null, orgSlug: string): Promise<HttpResult<OrgMembers | ErrorBody>>;
  updateMember(
    token: string | null,
    orgSlug: string,
    userId: string,
    body: OrgMemberUpdate,
  ): Promise<HttpResult<OrgMember | ErrorBody>>;
  removeMember(
    token: string | null,
    orgSlug: string,
    userId: string,
  ): Promise<HttpResult<null | ErrorBody>>;
  /** What removing this member would do, for the confirm dialog (REQ-733). */
  memberRemoval(
    token: string | null,
    orgSlug: string,
    userId: string,
  ): Promise<HttpResult<OrgMemberRemoval | ErrorBody>>;
  /** Puts a just-removed member back as they were (REQ-733). */
  restoreMember(
    token: string | null,
    orgSlug: string,
    userId: string,
  ): Promise<HttpResult<OrgMember | ErrorBody>>;
  transferOrg(
    token: string | null,
    orgSlug: string,
    userId: string,
  ): Promise<HttpResult<null | ErrorBody>>;
  createInvite(
    token: string | null,
    orgSlug: string,
    body: OrgInviteCreate,
  ): Promise<HttpResult<OrgInvite | ErrorBody>>;
  revokeInvite(
    token: string | null,
    orgSlug: string,
    inviteId: string,
  ): Promise<HttpResult<null | ErrorBody>>;
  /** No session needed: the link itself is the secret (REQ-732). */
  invitePreview(inviteToken: string): Promise<HttpResult<InvitePreview | ErrorBody>>;
  acceptInvite(token: string | null, inviteToken: string): Promise<HttpResult<null | ErrorBody>>;
  getUsage(token: string | null, orgSlug: string): Promise<HttpResult<OrgUsage | ErrorBody>>;
}

/**
 * Org routes act on the signed-in person, not on a workspace (REQ-730, REQ-731): they read the
 * session cookie themselves, as the account routes do, so the switcher can ask before the tab
 * has picked a workspace.
 */
export function createOrgController(deps: {
  readonly sessions: Pick<LoginService, 'current'>;
  readonly orgs: OrgService;
  /** Absent when the install can't mail an invite link (no public URL, or single mode). */
  readonly invites?: OrgInviteService;
}): OrgController {
  const NO_INVITES = toErrorResult({
    code: 'not_found',
    message: 'Invites need multi mode and RELAY_PUBLIC_URL',
  });
  async function signedIn(
    token: string | null,
  ): Promise<{ ok: true; user: OrgUser } | { ok: false; result: HttpResult<ErrorBody> }> {
    if (token === null) {
      return { ok: false, result: toErrorResult({ code: 'unauthorized', message: 'Sign in' }) };
    }
    const found = await deps.sessions.current(token);
    if (!found.ok) return { ok: false, result: toErrorResult(found.error) };
    return { ok: true, user: { id: found.value.user.id } };
  }

  function answer<T>(status: number, res: Result<T>): HttpResult<T | ErrorBody> {
    return res.ok ? { status, body: res.value, headers: PRIVATE } : toErrorResult(res.error);
  }

  return {
    async myOrgs(token) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      return answer(SUCCESS_STATUS.getMyOrgs, await deps.orgs.myOrgs(who.user));
    },
    async checkSlug(token, query) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      return answer(SUCCESS_STATUS.checkSlug, await deps.orgs.checkSlug(who.user, query));
    },
    async createOrg(token, body) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      return answer(SUCCESS_STATUS.createOrg, await deps.orgs.createOrg(who.user, body));
    },
    async updateOrg(token, orgSlug, body) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      return answer(SUCCESS_STATUS.updateOrg, await deps.orgs.updateOrg(who.user, orgSlug, body));
    },
    async listWorkspaces(token, orgSlug) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      return answer(
        SUCCESS_STATUS.listOrgWorkspaces,
        await deps.orgs.listWorkspaces(who.user, orgSlug),
      );
    },
    async createWorkspace(token, orgSlug, body) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      const res = await deps.orgs.createWorkspace(who.user, orgSlug, body);
      if (!res.ok) return toErrorResult(res.error);
      const { planWarning, ...workspace } = res.value;
      return {
        status: SUCCESS_STATUS.createWorkspace,
        body: workspace,
        headers:
          planWarning === undefined ? PRIVATE : { ...PRIVATE, ...planWarningHeader(planWarning) },
      };
    },
    async updateWorkspace(token, orgSlug, workspaceSlug, body) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      return answer(
        SUCCESS_STATUS.updateWorkspace,
        await deps.orgs.updateWorkspace(who.user, orgSlug, workspaceSlug, body),
      );
    },
    async listMembers(token, orgSlug) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      return answer(SUCCESS_STATUS.listOrgMembers, await deps.orgs.listMembers(who.user, orgSlug));
    },
    async updateMember(token, orgSlug, userId, body) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      return answer(
        SUCCESS_STATUS.updateOrgMember,
        await deps.orgs.updateMember(who.user, orgSlug, userId, body),
      );
    },
    async removeMember(token, orgSlug, userId) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      return answer(
        SUCCESS_STATUS.removeOrgMember,
        await deps.orgs.removeMember(who.user, orgSlug, userId),
      );
    },
    async memberRemoval(token, orgSlug, userId) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      return answer(
        SUCCESS_STATUS.getOrgMemberRemoval,
        await deps.orgs.removalImpact(who.user, orgSlug, userId),
      );
    },
    async restoreMember(token, orgSlug, userId) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      return answer(
        SUCCESS_STATUS.undoOrgMemberRemoval,
        await deps.orgs.undoRemoval(who.user, orgSlug, userId),
      );
    },
    async transferOrg(token, orgSlug, userId) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      return answer(
        SUCCESS_STATUS.transferOrg,
        await deps.orgs.transferOrg(who.user, orgSlug, userId),
      );
    },
    async createInvite(token, orgSlug, body) {
      // Before the session check: where invites aren't offered the route is simply absent.
      if (deps.invites === undefined) return NO_INVITES;
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      return answer(
        SUCCESS_STATUS.createOrgInvite,
        await deps.invites.invite(who.user, orgSlug, body),
      );
    },
    async invitePreview(inviteToken) {
      if (deps.invites === undefined) return NO_INVITES;
      return answer(SUCCESS_STATUS.invitePreview, await deps.invites.preview(inviteToken));
    },
    async acceptInvite(token, inviteToken) {
      if (deps.invites === undefined) return NO_INVITES;
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      const res = await deps.invites.accept(who.user, inviteToken);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.acceptOrgInvite,
        body: null,
        headers: res.value === null ? PRIVATE : { ...PRIVATE, ...planWarningHeader(res.value) },
      };
    },
    async revokeInvite(token, orgSlug, inviteId) {
      // Before the session check: where invites aren't offered the route is simply absent.
      if (deps.invites === undefined) return NO_INVITES;
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      return answer(
        SUCCESS_STATUS.revokeOrgInvite,
        await deps.invites.revoke(who.user, orgSlug, inviteId),
      );
    },
    async getUsage(token, orgSlug) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      return answer(SUCCESS_STATUS.getOrgUsage, await deps.orgs.usage(who.user, orgSlug));
    },
  };
}
