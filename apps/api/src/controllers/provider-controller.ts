import type { SignInError, SignInProvider } from '@relay/contract';
import {
  clearedProviderFlowCookie,
  providerFlowCookie,
  providerFlowFrom,
  type ProviderFlow,
  type ProviderIntent,
} from '../lib/sign-in-providers.js';
import { sessionCookie, sessionTokenFrom } from '../lib/session-token.js';
import type { Logger } from '../observability/logger.js';
import type { AuthTrail } from '../services/auth-audit.js';
import type { LoginService } from '../services/login-service.js';
import type {
  ProviderFailureReason,
  ProviderOutcome,
  ProviderSignInService,
} from '../services/provider-sign-in-service.js';
import { endPriorSession } from './auth-controller.js';
import { SUCCESS_STATUS, type HttpResult } from './http-result.js';

export interface ProviderController {
  start(
    provider: SignInProvider,
    intent: ProviderIntent,
    invite: string | null,
    cookieHeader: string | undefined,
    log: Logger,
    terms?: string | null,
  ): Promise<HttpResult<null>>;
  callback(
    provider: SignInProvider,
    callbackQuery: string,
    cookieHeader: string | undefined,
    userAgent: string | null,
    log: Logger,
    trail?: AuthTrail,
    ip?: string,
  ): Promise<HttpResult<null>>;
}

// The console's hash routes, which read `error`, `linked` and `invite` (D-2096).
const CONSOLE = '/console/';
const ACCOUNT_PAGE = '/console/#/settings/account';
const ERROR_PARAM: Record<ProviderFailureReason, SignInError> = {
  unavailable: 'sso_unavailable',
  failed: 'sso_failed',
  no_account: 'no_account',
  link_required: 'link_required',
  identity_taken: 'identity_taken',
  reauth_required: 'reauth_required',
  terms_outdated: 'terms_outdated',
  signup_refused: 'signup_refused',
  sso_required: 'sso_required',
};
const NO_STORE = { 'cache-control': 'no-store' };

function redirect(location: string, cookies: string[]): HttpResult<null> {
  return {
    status: SUCCESS_STATUS.oidcCallback,
    body: null,
    headers: { ...NO_STORE, location, 'set-cookie': cookies },
  };
}

/** Where a refusal lands: the page the person started on, with the invite kept if any. */
function failurePage(
  intent: ProviderIntent | null,
  reason: ProviderFailureReason,
  invite: string | null,
): string {
  const error = `error=${ERROR_PARAM[reason]}`;
  if (intent === 'link') return `${ACCOUNT_PAGE}?${error}`;
  const page = intent === 'signup' ? 'signup' : 'sign-in';
  return `${CONSOLE}#/${page}?${error}${invite === null ? '' : `&invite=${invite}`}`;
}

/**
 * The browser side of Google and GitHub sign-in (REQ-722): every answer is a redirect a person's
 * browser follows, never JSON. A refusal clears the flow cookie, so a state can't be replayed.
 */
export function createProviderController(deps: {
  readonly service: ProviderSignInService;
  readonly sessions: Pick<LoginService, 'current' | 'logout'>;
  readonly now?: () => number;
}): ProviderController {
  const now = deps.now ?? Date.now;
  const sessionOf = async (
    cookieHeader: string | undefined,
  ): Promise<{ userId: string; signedInAt: Date } | null> => {
    const token = sessionTokenFrom(cookieHeader);
    if (token === null) return null;
    const found = await deps.sessions.current(token);
    return found.ok ? { userId: found.value.user.id, signedInAt: found.value.createdAt } : null;
  };

  return {
    async start(provider, intent, invite, cookieHeader, log, terms = null) {
      if (intent === 'link') {
        const current = await sessionOf(cookieHeader);
        if (current === null) return redirect(`${CONSOLE}#/sign-in`, [clearedProviderFlowCookie()]);
        if (!deps.service.recent(current.signedInAt)) {
          return redirect(failurePage('link', 'reauth_required', null), [
            clearedProviderFlowCookie(),
          ]);
        }
      }
      const res = await deps.service.start(provider, intent, invite, terms);
      if (!res.ok) {
        log.warn(
          { provider, reason: res.reason, detail: res.detail },
          'provider sign-in could not start',
        );
        return redirect(failurePage(intent, 'unavailable', invite), [clearedProviderFlowCookie()]);
      }
      return {
        status: SUCCESS_STATUS.oidcStart,
        body: null,
        headers: {
          ...NO_STORE,
          location: res.url.href,
          'set-cookie': [providerFlowCookie(res.flow, now())],
        },
      };
    },

    async callback(provider, callbackQuery, cookieHeader, userAgent, log, trail, ip) {
      const flow: ProviderFlow | null = providerFlowFrom(cookieHeader, now());
      let res: ProviderOutcome;
      try {
        res = await deps.service.finish({
          provider,
          callbackQuery,
          flow,
          session: flow?.intent === 'link' ? await sessionOf(cookieHeader) : null,
          userAgent,
          ...(trail === undefined ? {} : { trail }),
          ...(ip === undefined ? {} : { ip }),
        });
      } catch (err) {
        log.error({ err, provider }, 'provider sign-in failed');
        return redirect(failurePage(flow?.intent ?? null, 'unavailable', flow?.invite ?? null), [
          clearedProviderFlowCookie(),
        ]);
      }
      if (!res.ok) {
        // The reason and the check that failed; never the code, a token or a claim.
        log.info({ provider, reason: res.reason, detail: res.detail }, 'provider sign-in refused');
        return redirect(failurePage(flow?.intent ?? null, res.reason, flow?.invite ?? null), [
          clearedProviderFlowCookie(),
        ]);
      }
      if (res.kind === 'linked') {
        log.info({ provider }, 'provider linked');
        return redirect(`${ACCOUNT_PAGE}?linked=${provider}`, [clearedProviderFlowCookie()]);
      }
      const { session, sessionId, token } = res.signedIn;
      await endPriorSession(deps.sessions, sessionTokenFrom(cookieHeader), log, trail);
      log.info(
        { user_id: session.user.id, session_id: sessionId, method: provider, linked: res.linked },
        'signed in',
      );
      const invite = res.flow.invite;
      return redirect(invite === null ? CONSOLE : `${CONSOLE}#/invite/${invite}`, [
        sessionCookie(token, (session.expiresAt.getTime() - now()) / 1_000),
        clearedProviderFlowCookie(),
      ]);
    },
  };
}
