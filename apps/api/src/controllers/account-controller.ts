import type {
  Account,
  AccountExport,
  AccountExportCreated,
  AccountExports,
  ErrorBody,
  SignInProvider,
  TotpEnrolment,
} from '@relay/contract';
import type {
  AccountExportService,
  AccountExportSummary,
} from '../services/account-export-service.js';
import type { AccountService, AccountView } from '../services/account-service.js';
import type { AuthTrail } from '../services/auth-audit.js';
import type { LoginService } from '../services/login-service.js';
import type { ProviderSignInService } from '../services/provider-sign-in-service.js';
import type { AccountUser, TotpEnrolmentService } from '../services/totp-enrolment-service.js';
import { clearedSessionCookie } from '../lib/session-token.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

// A TOTP secret or the person's own details are in these answers: nothing in between may keep them.
const NO_STORE = { 'cache-control': 'no-store' };

export interface AccountController {
  unlinkIdentity(
    token: string | null,
    provider: SignInProvider,
    trail: AuthTrail,
  ): Promise<HttpResult<null | ErrorBody>>;
  getAccount(token: string | null): Promise<HttpResult<Account | ErrorBody>>;
  updateAccount(
    token: string | null,
    displayName: string,
    trail: AuthTrail,
  ): Promise<HttpResult<Account | ErrorBody>>;
  changePassword(
    token: string | null,
    change: { readonly currentPassword?: string | undefined; readonly newPassword: string },
    trail: AuthTrail,
  ): Promise<HttpResult<null | ErrorBody>>;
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
  deleteAccount(
    token: string | null,
    confirm: { readonly email: string; readonly code?: string | undefined },
    trail: AuthTrail,
  ): Promise<HttpResult<null | ErrorBody>>;
  createExport(
    token: string | null,
    trail: AuthTrail,
  ): Promise<HttpResult<AccountExportCreated | ErrorBody>>;
  listExports(token: string | null): Promise<HttpResult<AccountExports | ErrorBody>>;
  /** The export file as JSON text, or an error body. */
  downloadExport(
    token: string | null,
    id: string,
    trail: AuthTrail,
  ): Promise<HttpResult<string | ErrorBody>>;
}

/**
 * The signed-in person's own account (REQ-725). These routes act on the user, not a workspace,
 * so they read the session cookie themselves, as /auth/session does, and work for someone who
 * belongs to no workspace yet.
 */
export function createAccountController(deps: {
  readonly sessions: Pick<LoginService, 'current'>;
  readonly totp: TotpEnrolmentService;
  readonly account: AccountService;
  /** Google and GitHub sign-in (REQ-722); absent when neither is set up. */
  readonly providers?: ProviderSignInService;
  /** Export my data (REQ-726 part three); absent, the export routes answer 404. */
  readonly exports?: AccountExportService;
}): AccountController {
  const noExports = toErrorResult({ code: 'not_found', message: 'Data export is not set up' });
  const signedIn = async (
    token: string | null,
  ): Promise<
    | { ok: true; user: AccountUser; sessionId: string; signedInAt: Date }
    | { ok: false; result: HttpResult<ErrorBody> }
  > => {
    const unauthorized = toErrorResult({ code: 'unauthorized', message: 'No active session' });
    if (token === null) return { ok: false, result: unauthorized };
    const found = await deps.sessions.current(token);
    if (!found.ok) return { ok: false, result: toErrorResult(found.error) };
    return {
      ok: true,
      user: { id: found.value.user.id, email: found.value.user.email },
      sessionId: found.value.id,
      signedInAt: found.value.createdAt,
    };
  };
  const caller = (who: { user: AccountUser; sessionId: string; signedInAt: Date }) => ({
    userId: who.user.id,
    sessionId: who.sessionId,
    signedInAt: who.signedInAt,
  });
  const account = (status: number, res: Awaited<ReturnType<AccountService['get']>>) =>
    res.ok ? { status, body: toAccount(res.value), headers: NO_STORE } : toErrorResult(res.error);
  const done = (status: number, res: Awaited<ReturnType<TotpEnrolmentService['confirm']>>) =>
    res.ok ? { status, body: null, headers: NO_STORE } : toErrorResult(res.error);

  return {
    async unlinkIdentity(token, provider, trail) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      if (deps.providers === undefined) {
        return toErrorResult({ code: 'not_found', message: `${provider} is not linked` });
      }
      // Unlinking ends every other session, so a stolen older session can't use it to cut
      // the owner off.
      if (!deps.providers.recent(who.signedInAt)) {
        return toErrorResult({
          code: 'forbidden',
          message: 'Sign in again, then unlink within 10 minutes',
        });
      }
      return done(
        SUCCESS_STATUS.unlinkIdentity,
        await deps.providers.unlink(caller(who), provider, trail),
      );
    },
    async deleteAccount(token, confirm, trail) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      const res = await deps.account.deleteAccount(
        caller(who),
        confirm,
        (code) => deps.totp.proveCode(who.user, code),
        trail,
      );
      if (!res.ok) return toErrorResult(res.error);
      // Its sessions went with the account; this clears the browser's copy too.
      return {
        status: SUCCESS_STATUS.deleteAccount,
        body: null,
        headers: { ...NO_STORE, 'set-cookie': clearedSessionCookie() },
      };
    },
    async createExport(token, trail) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      if (deps.exports === undefined) return noExports;
      const res = await deps.exports.create(who.user.id, trail);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.createAccountExport,
        body: { ...toExport(res.value), emailed: res.value.emailed },
        headers: NO_STORE,
      };
    },
    async listExports(token) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      if (deps.exports === undefined) return noExports;
      const res = await deps.exports.list(who.user.id);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.listAccountExports,
        body: { exports: res.value.map(toExport) },
        headers: NO_STORE,
      };
    },
    async downloadExport(token, id, trail) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      if (deps.exports === undefined) return noExports;
      const res = await deps.exports.download(who.user.id, id, trail);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.downloadAccountExport,
        body: res.value.text,
        headers: {
          ...NO_STORE,
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': `attachment; filename="${res.value.fileName}"`,
        },
      };
    },
    async getAccount(token) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      return account(SUCCESS_STATUS.getAccount, await deps.account.get(caller(who)));
    },
    async updateAccount(token, displayName, trail) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      return account(
        SUCCESS_STATUS.updateAccount,
        await deps.account.rename(caller(who), displayName, trail),
      );
    },
    async changePassword(token, change, trail) {
      const who = await signedIn(token);
      if (!who.ok) return who.result;
      return done(
        SUCCESS_STATUS.changePassword,
        await deps.account.changePassword(caller(who), change, trail),
      );
    },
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

function toExport(e: AccountExportSummary): AccountExport {
  return {
    id: e.id,
    created_at: e.createdAt.toISOString(),
    expires_at: e.expiresAt.toISOString(),
    bytes: e.bytes,
  };
}

function toAccount(v: AccountView): Account {
  return {
    id: v.id,
    email: v.email,
    display_name: v.displayName,
    email_verified: v.emailVerified,
    has_password: v.hasPassword,
    totp_enabled: v.totpEnabled,
    totp_required: v.totpRequired,
    identities: v.identities.map((i) => ({
      provider: i.provider,
      email: i.email,
      linked_at: i.linkedAt.toISOString(),
    })),
    sole_owner_of: v.soleOwnerOf.map((o) => ({ org_id: o.orgId, name: o.name })),
    created_at: v.createdAt.toISOString(),
  };
}
