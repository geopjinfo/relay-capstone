import type { ErrorBody, MyOrgs, SlugCheck, SlugCheckQuery } from '@relay/contract';
import type { LoginService } from '../services/login-service.js';
import type { OrgService, OrgUser } from '../services/org-service.js';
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
}

/**
 * Org routes act on the signed-in person, not on a workspace (REQ-730, REQ-731): they read the
 * session cookie themselves, as the account routes do, so the switcher can ask before the tab
 * has picked a workspace.
 */
export function createOrgController(deps: {
  readonly sessions: Pick<LoginService, 'current'>;
  readonly orgs: OrgService;
}): OrgController {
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
  };
}
