import type {
  ErrorBody,
  OrgDomain,
  OrgDomainCreate,
  OrgSso,
  OrgSsoEnforce,
  OrgSsoWrite,
} from '@relay/contract';
import type { LoginService } from '../services/login-service.js';
import type { OrgUser } from '../services/org-service.js';
import type { OrgSsoService } from '../services/org-sso-service.js';
import type { Result } from '../services/result.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

const PRIVATE = { 'cache-control': 'private, no-store' };

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

export interface OrgSsoController {
  get(token: string | null, orgSlug: string): Res<OrgSso>;
  put(token: string | null, orgSlug: string, body: OrgSsoWrite): Res<OrgSso>;
  enforce(token: string | null, orgSlug: string, body: OrgSsoEnforce): Res<OrgSso>;
  remove(token: string | null, orgSlug: string): Res<null>;
  addDomain(token: string | null, orgSlug: string, body: OrgDomainCreate): Res<OrgDomain>;
  verifyDomain(token: string | null, orgSlug: string, domain: string): Res<OrgDomain>;
  removeDomain(token: string | null, orgSlug: string, domain: string): Res<null>;
}

/** Org SSO routes act on the signed-in person, like the other org routes (REQ-736). */
export function createOrgSsoController(deps: {
  readonly sessions: Pick<LoginService, 'current'>;
  readonly sso: OrgSsoService;
}): OrgSsoController {
  async function as<T>(
    token: string | null,
    status: number,
    run: (user: OrgUser) => Promise<Result<T>>,
  ): Res<T> {
    if (token === null) return toErrorResult({ code: 'unauthorized', message: 'Sign in' });
    const found = await deps.sessions.current(token);
    if (!found.ok) return toErrorResult(found.error);
    const res = await run({ id: found.value.user.id });
    return res.ok ? { status, body: res.value, headers: PRIVATE } : toErrorResult(res.error);
  }
  return {
    get: (token, orgSlug) => as(token, SUCCESS_STATUS.getOrgSso, (u) => deps.sso.get(u, orgSlug)),
    put: (token, orgSlug, body) =>
      as(token, SUCCESS_STATUS.putOrgSso, (u) => deps.sso.put(u, orgSlug, body)),
    enforce: (token, orgSlug, body) =>
      as(token, SUCCESS_STATUS.enforceOrgSso, (u) => deps.sso.enforce(u, orgSlug, body)),
    remove: (token, orgSlug) =>
      as(token, SUCCESS_STATUS.deleteOrgSso, (u) => deps.sso.remove(u, orgSlug)),
    addDomain: (token, orgSlug, body) =>
      as(token, SUCCESS_STATUS.addOrgDomain, (u) => deps.sso.addDomain(u, orgSlug, body)),
    verifyDomain: (token, orgSlug, domain) =>
      as(token, SUCCESS_STATUS.verifyOrgDomain, (u) => deps.sso.verifyDomain(u, orgSlug, domain)),
    removeDomain: (token, orgSlug, domain) =>
      as(token, SUCCESS_STATUS.removeOrgDomain, (u) => deps.sso.removeDomain(u, orgSlug, domain)),
  };
}
