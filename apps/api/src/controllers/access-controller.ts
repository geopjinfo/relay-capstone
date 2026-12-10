import type { ErrorBody, SignInOptions, SignupAccepted } from '@relay/contract';
import type { AccountEmailService } from '../services/account-email-service.js';
import type { AuthTrail } from '../services/auth-audit.js';
import type { SignupRequest, SignupService } from '../services/signup-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

// Reset and verify answers say something about the person's account: nothing in between may keep them.
const NO_STORE = { 'cache-control': 'no-store' };

export interface AccessController {
  options(): HttpResult<SignInOptions>;
  requestPasswordReset(email: string): Promise<HttpResult<null | ErrorBody>>;
  confirmPasswordReset(
    token: string,
    password: string,
    trail: AuthTrail,
  ): Promise<HttpResult<null | ErrorBody>>;
  verifyEmail(token: string, trail: AuthTrail): Promise<HttpResult<null | ErrorBody>>;
  resendVerification(email: string): Promise<HttpResult<null | ErrorBody>>;
  signUp(
    request: SignupRequest,
    ip: string,
    trail: AuthTrail,
  ): Promise<HttpResult<SignupAccepted | ErrorBody>>;
}

/**
 * What the sign-in and sign-up pages offer, and the emailed links that work before anyone is
 * signed in (REQ-720, REQ-721, REQ-723). Without an email service (single mode, or no
 * RELAY_PUBLIC_URL to build links from) the link routes answer 404, as an absent route would.
 */
export function createAccessController(deps: {
  readonly options: SignInOptions;
  readonly email: AccountEmailService | null;
  /** Password reset needs local passwords; with only providers or SSO there is nothing to reset. */
  readonly passwordReset: boolean;
  /** Absent when sign-up isn't offered; `inviteOnly` (RELAY_SIGNUP=invite_only) turns it off for now. */
  readonly signup?: { readonly service: SignupService; readonly inviteOnly: boolean };
}): AccessController {
  const notOffered = (what: string) =>
    toErrorResult({ code: 'not_found', message: `${what} is not offered on this install` });
  const accepted = (status: number) => ({ status, body: null, headers: NO_STORE });
  return {
    options() {
      return { status: SUCCESS_STATUS.signInOptions, body: deps.options, headers: NO_STORE };
    },
    async requestPasswordReset(email) {
      if (deps.email === null || !deps.passwordReset) return notOffered('Password reset');
      const res = await deps.email.requestReset(email);
      return res.ok ? accepted(SUCCESS_STATUS.requestPasswordReset) : toErrorResult(res.error);
    },
    async confirmPasswordReset(token, password, trail) {
      if (deps.email === null || !deps.passwordReset) return notOffered('Password reset');
      const res = await deps.email.confirmReset(token, password, trail);
      return res.ok ? accepted(SUCCESS_STATUS.confirmPasswordReset) : toErrorResult(res.error);
    },
    async verifyEmail(token, trail) {
      if (deps.email === null) return notOffered('Email verification');
      const res = await deps.email.verifyEmail(token, trail);
      return res.ok ? accepted(SUCCESS_STATUS.verifyEmail) : toErrorResult(res.error);
    },
    async signUp(request, ip, trail) {
      const signup = deps.signup;
      if (signup === undefined) return notOffered('Sign-up');
      // TODO(REQ-732): take invite-only sign-ups once the invite can be checked; an unchecked token
      // would let anyone through.
      if (signup.inviteOnly) return notOffered('Sign-up');
      const res = await signup.service.signUp(request, ip, trail);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.signUp,
        body: { status: 'verification_sent' as const },
        headers: NO_STORE,
      };
    },
    async resendVerification(email) {
      if (deps.email === null) return notOffered('Email verification');
      await deps.email.resendVerification(email);
      return accepted(SUCCESS_STATUS.resendVerification);
    },
  };
}
