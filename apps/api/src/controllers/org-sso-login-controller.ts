import type { SignInError } from '@relay/contract';
import {
  clearedOrgSamlFlowCookie,
  clearedSsoFlowCookie,
  orgSamlFlowCookie,
  orgSamlFlowFrom,
  ssoFlowCookie,
  ssoFlowFrom,
} from '../lib/oidc-flow.js';
import { addressBucket } from '../lib/rate-limiter.js';
import { sessionCookie, sessionTokenFrom } from '../lib/session-token.js';
import type { Logger } from '../observability/logger.js';
import type { AuthTrail } from '../services/auth-audit.js';
import type { LoginService } from '../services/login-service.js';
import type {
  OrgSsoFailureReason,
  OrgSsoLoginService,
  OrgSsoOutcome,
} from '../services/org-sso-login-service.js';
import { endPriorSession } from './auth-controller.js';
import { SUCCESS_STATUS, type HttpResult } from './http-result.js';
import { SIGN_IN_PATH, SIGNED_IN_PATH } from './oidc-controller.js';

const ERROR_PARAM: Record<OrgSsoFailureReason, SignInError> = {
  not_configured: 'sso_not_configured',
  unavailable: 'sso_unavailable',
  failed: 'sso_failed',
  no_account: 'no_account',
  mfa_required: 'mfa_required',
  totp_enrolment_required: 'totp_enrolment_required',
};

const NO_STORE = { 'cache-control': 'no-store' };
// Starts per address a minute: each may open a secret and reach out to an org's provider.
const STARTS_PER_MINUTE = 20;
const TRACKED_ADDRESSES = 10_000;

function redirect(status: number, location: string, cookies: string[]): HttpResult<null> {
  return { status, body: null, headers: { ...NO_STORE, location, 'set-cookie': cookies } };
}

export interface OrgSsoLoginController {
  start(email: string, ip: string, log: Logger): Promise<HttpResult<null>>;
  callback(
    callbackQuery: string,
    cookieHeader: string | undefined,
    userAgent: string | null,
    log: Logger,
    trail?: AuthTrail,
  ): Promise<HttpResult<null>>;
  /** An org's SAML IdP posting its Response (REQ-737 part two); `form` is the urlencoded body. */
  acs(
    form: string,
    cookieHeader: string | undefined,
    userAgent: string | null,
    log: Logger,
    trail?: AuthTrail,
  ): Promise<HttpResult<null>>;
}

const CLEARED = [clearedSsoFlowCookie(), clearedOrgSamlFlowCookie()];

/**
 * The browser side of signing in through an org's own provider (REQ-736 part two), shaped as
 * OIDC sign-in's: redirects only, every failure to the sign-in page with a reason, and the flow
 * cookie cleared on every answer from the callback.
 */
export function createOrgSsoLoginController(
  service: OrgSsoLoginService,
  sessions: Pick<LoginService, 'logout'>,
  now: () => number = Date.now,
): OrgSsoLoginController {
  const starts = new Map<string, { count: number; resetAt: number }>();
  const startAllowed = (ip: string): boolean => {
    const t = now();
    // An IPv6 client is its /64, so rotating addresses inside it doesn't dodge the limit.
    const bucket = addressBucket(ip);
    const seen = starts.get(bucket);
    if (seen === undefined || seen.resetAt <= t) {
      starts.delete(bucket);
      // Full: the oldest window goes. Refusing newcomers instead would let a flood of addresses
      // lock everyone else out; dropping one old count costs only that address a fresh minute.
      if (starts.size >= TRACKED_ADDRESSES) {
        const oldest = starts.keys().next();
        if (oldest.done !== true) starts.delete(oldest.value);
      }
      starts.set(bucket, { count: 1, resetAt: t + 60_000 });
      return true;
    }
    seen.count += 1;
    return seen.count <= STARTS_PER_MINUTE;
  };
  const failed = (reason: OrgSsoFailureReason, status: number): HttpResult<null> =>
    redirect(status, `${SIGN_IN_PATH}?error=${ERROR_PARAM[reason]}`, CLEARED);

  async function finish(
    protocol: 'oidc' | 'saml',
    callbackQuery: string,
    cookieHeader: string | undefined,
    userAgent: string | null,
    log: Logger,
    trail: AuthTrail | undefined,
  ): Promise<HttpResult<null>> {
    let res: OrgSsoOutcome;
    try {
      res = await service.finish({
        callbackQuery,
        protocol,
        started:
          protocol === 'saml'
            ? orgSamlFlowFrom(cookieHeader, now())
            : ssoFlowFrom(cookieHeader, now()),
        userAgent,
        ...(trail === undefined ? {} : { trail }),
      });
    } catch (err) {
      log.error({ err }, 'org sso sign-in failed');
      return failed('unavailable', SUCCESS_STATUS.orgSsoCallback);
    }
    if (!res.ok) {
      log.info({ reason: res.reason, detail: res.detail }, 'org sso sign-in refused');
      return failed(res.reason, SUCCESS_STATUS.orgSsoCallback);
    }
    const { session, sessionId, token } = res.signedIn;
    await endPriorSession(sessions, sessionTokenFrom(cookieHeader), log, trail);
    log.info(
      {
        user_id: session.user.id,
        session_id: sessionId,
        method: protocol === 'saml' ? 'org_saml' : 'org_sso',
        org_id: res.orgId,
        linked: res.linked,
        joined: res.joined,
        created: res.created,
      },
      'signed in',
    );
    return redirect(SUCCESS_STATUS.orgSsoCallback, SIGNED_IN_PATH, [
      sessionCookie(token, (session.expiresAt.getTime() - now()) / 1_000),
      ...CLEARED,
    ]);
  }

  return {
    async start(email, ip, log) {
      if (!startAllowed(ip)) {
        log.warn({ ip }, 'org sso sign-in starts over the limit');
        return failed('unavailable', SUCCESS_STATUS.orgSsoStart);
      }
      const res = await service.start(email);
      if (!res.ok) {
        log.info({ reason: res.reason, detail: res.detail }, 'org sso sign-in could not start');
        return failed(res.reason, SUCCESS_STATUS.orgSsoStart);
      }
      return redirect(SUCCESS_STATUS.orgSsoStart, res.url.href, [
        res.protocol === 'saml'
          ? orgSamlFlowCookie(res.orgId, res.flow, now())
          : ssoFlowCookie(res.orgId, res.flow, now()),
      ]);
    },

    callback: (callbackQuery, cookieHeader, userAgent, log, trail) =>
      finish('oidc', callbackQuery, cookieHeader, userAgent, log, trail),

    acs: (form, cookieHeader, userAgent, log, trail) =>
      finish('saml', form, cookieHeader, userAgent, log, trail),
  };
}
