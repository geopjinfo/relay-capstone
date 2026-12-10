import type { ErrorBody, TotpEnrolment } from '@relay/contract';
import type { AuthTrail } from '../services/auth-audit.js';
import type { LoginService } from '../services/login-service.js';
import type { AccountUser, TotpEnrolmentService } from '../services/totp-enrolment-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

// A TOTP secret is in this answer: nothing in between may keep it.
const NO_STORE = { 'cache-control': 'no-store' };

export interface AccountController {
  beginTotp(token: string | null, password: string): Promise<HttpResult<TotpEnrolment | ErrorBody>>;
  confirmTotp(
    token: string | null,
    code: string,
    trail: AuthTrail,
  ): Promise<HttpResult<null | ErrorBody>>;
  disableTotp(
    token: string | null,
    code: string,
    trail: AuthTrail,
  ): Promise<HttpResult<null | ErrorBody>>;
}

/**
 * The signed-in person's own account (REQ-725). These routes act on the user, not a workspace,
 * so they read the session cookie themselves, as /auth/session does, and work for someone who
 * belongs to no workspace yet.
 */
export function createAccountController(deps: {
  readonly sessions: Pick<LoginService, 'current'>;
  readonly totp: TotpEnrolmentService;
}): AccountController {
  const signedIn = async (
    token: string | null,
  ): Promise<{ ok: true; user: AccountUser } | { ok: false; result: HttpResult<ErrorBody> }> => {
    const unauthorized = toErrorResult({ code: 'unauthorized', message: 'No active session' });
    if (token === null) return { ok: false, result: unauthorized };
    const found = await deps.sessions.current(token);
    if (!found.ok) return { ok: false, result: toErrorResult(found.error) };
    return { ok: true, user: { id: found.value.user.id, email: found.value.user.email } };
  };
  const done = (status: number, res: Awaited<ReturnType<TotpEnrolmentService['confirm']>>) =>
    res.ok ? { status, body: null, headers: NO_STORE } : toErrorResult(res.error);

  return {
    async beginTotp(token, password) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      const res = await deps.totp.begin(who.user, password);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.beginTotp,
        body: {
          secret: res.value.secret,
          otpauth_uri: res.value.otpauthUri,
          expires_at: res.value.expiresAt.toISOString(),
        },
        headers: NO_STORE,
      };
    },
    async confirmTotp(token, code, trail) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      return done(SUCCESS_STATUS.confirmTotp, await deps.totp.confirm(who.user, code, trail));
    },
    async disableTotp(token, code, trail) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      return done(SUCCESS_STATUS.disableTotp, await deps.totp.disable(who.user, code, trail));
    },
  };
}
