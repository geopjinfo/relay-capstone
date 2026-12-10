import type { SignInError } from '@relay/contract';
import {
  clearedFlowCookie,
  clearedSamlFlowCookie,
  flowCookie,
  flowFrom,
  samlFlowCookie,
  samlFlowFrom,
  type OidcFlow,
} from '../lib/oidc-flow.js';
import { sessionCookie, sessionTokenFrom } from '../lib/session-token.js';
import type { Logger } from '../observability/logger.js';
import type {
  OidcFailureReason,
  OidcLoginService,
  OidcOutcome,
} from '../services/oidc-login-service.js';
import type { AuthTrail } from '../services/auth-audit.js';
import type { LoginService } from '../services/login-service.js';
import { endPriorSession } from './auth-controller.js';
import { SUCCESS_STATUS, type HttpResult } from './http-result.js';

export interface OidcController {
  start(log: Logger): Promise<HttpResult<null>>;
  callback(
    callbackQuery: string,
    cookieHeader: string | undefined,
    userAgent: string | null,
    log: Logger,
    trail?: AuthTrail,
  ): Promise<HttpResult<null>>;
}

/**
 * Where the browser lands: the console, which the api serves under /console/ with hash routes,
 * or its sign-in page, which reads `error` (REQ-211, D-290).
 */
export const SIGNED_IN_PATH = '/console/';
export const SIGN_IN_PATH = '/console/#/sign-in';
const ERROR_PARAM: Record<OidcFailureReason, SignInError> = {
  unavailable: 'sso_unavailable',
  failed: 'sso_failed',
  no_account: 'no_account',
  mfa_required: 'mfa_required',
  totp_enrolment_required: 'totp_enrolment_required',
  sso_required: 'sso_required',
};

const NO_STORE = { 'cache-control': 'no-store' };

/** Where a sign-in's flow travels between start and callback. */
export interface FlowCookies {
  set(flow: OidcFlow, nowMs: number): string;
  cleared(): string;
  read(cookieHeader: string | undefined, nowMs: number): OidcFlow | null;
}

export const OIDC_FLOW_COOKIES: FlowCookies = {
  set: flowCookie,
  cleared: clearedFlowCookie,
  read: flowFrom,
};

/** SAML's flow cookie (REQ-737), which must reach the IdP's cross-site POST. */
export const SAML_FLOW_COOKIES: FlowCookies = {
  set: samlFlowCookie,
  cleared: clearedSamlFlowCookie,
  read: samlFlowFrom,
};

function redirect(status: number, location: string, cookies: string[]): HttpResult<null> {
  return { status, body: null, headers: { ...NO_STORE, location, 'set-cookie': cookies } };
}

/**
 * The browser side of OIDC sign-in: both answers are redirects, never JSON, since a person's
 * browser follows them. Every failure lands on the sign-in page with a reason code and clears
 * the flow cookie, so a refused callback can't be retried with the same state.
 */
export function createOidcController(
  service: OidcLoginService,
  now: () => number = Date.now,
  /** Ends a session the browser already held (REQ-276); absent in tests that don't look. */
  sessions?: Pick<LoginService, 'logout'>,
  cookies: FlowCookies = OIDC_FLOW_COOKIES,
): OidcController {
  const failed = (reason: OidcFailureReason): HttpResult<null> =>
    redirect(SUCCESS_STATUS.oidcCallback, `${SIGN_IN_PATH}?error=${ERROR_PARAM[reason]}`, [
      cookies.cleared(),
    ]);
  return {
    async start(log) {
      const res = await service.start();
      if (!res.ok) {
        log.warn({ reason: res.reason, detail: res.detail }, 'oidc sign-in could not start');
        return failed(res.reason);
      }
      return redirect(SUCCESS_STATUS.oidcStart, res.url.href, [cookies.set(res.flow, now())]);
    },

    async callback(callbackQuery, cookieHeader, userAgent, log, trail) {
      let res: OidcOutcome;
      try {
        res = await service.finish({
          callbackQuery,
          flow: cookies.read(cookieHeader, now()),
          userAgent,
          ...(trail === undefined ? {} : { trail }),
        });
      } catch (err) {
        // A browser followed this redirect, so even a database failure answers with one, and
        // the flow cookie still goes.
        log.error({ err }, 'oidc sign-in failed');
        return failed('unavailable');
      }
      if (!res.ok) {
        // The reason and the check that failed; never the code, a token or a claim.
        log.info({ reason: res.reason, detail: res.detail }, 'oidc sign-in refused');
        return failed(res.reason);
      }
      const { session, sessionId, token } = res.signedIn;
      if (sessions !== undefined) {
        await endPriorSession(sessions, sessionTokenFrom(cookieHeader), log, trail);
      }
      log.info(
        { user_id: session.user.id, session_id: sessionId, method: 'oidc', linked: res.linked },
        'signed in',
      );
      return redirect(SUCCESS_STATUS.oidcCallback, SIGNED_IN_PATH, [
        sessionCookie(token, (session.expiresAt.getTime() - now()) / 1_000),
        cookies.cleared(),
      ]);
    },
  };
}
