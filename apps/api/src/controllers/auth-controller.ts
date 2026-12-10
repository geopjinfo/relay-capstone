import type {
  AuthMethods,
  ErrorBody,
  LoginRequest,
  SessionView,
  WorkspaceRole,
} from '@relay/contract';
import {
  clearedSessionCookie,
  runEventSessionHeaders,
  sessionCookie,
} from '../lib/session-token.js';
import type { Logger } from '../observability/logger.js';
import type { SecurityEventSink } from '../observability/security-events.js';
import type { AuthTrail } from '../services/auth-audit.js';
import type { LoginService, SessionDetails } from '../services/login-service.js';
import { addressBucket } from '../lib/rate-limiter.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

/** The request as the controller needs it: where it came from, and its logger. */
export interface AuthRequest {
  readonly ip: string;
  readonly userAgent: string | null;
  readonly log: Logger;
  /** The request's ids for its audit row (REQ-215). */
  readonly trail?: AuthTrail;
  /** A session token the browser already held, ended once the new session exists (REQ-276). */
  readonly priorToken?: string | null;
}

/**
 * Ends the session a browser held before it signed in again, so a token planted or left in that
 * browser stops working the moment someone signs in there (ASVS 5.0 7.2.4). A failure here
 * doesn't undo the new sign-in: the old session still expires on its own.
 */
export async function endPriorSession(
  service: Pick<LoginService, 'logout'>,
  token: string | null | undefined,
  log: Logger,
  trail?: AuthTrail,
): Promise<void> {
  if (token === null || token === undefined) return;
  try {
    const ended = await service.logout(token, trail, 'replaced_on_sign_in');
    if (!ended.ok) {
      log.warn({ code: ended.error.code }, 'could not end the previous session on sign-in');
    } else if (ended.value !== null) {
      log.info({ session_id: ended.value.sessionId }, 'previous session ended on sign-in');
    }
  } catch (err) {
    log.warn({ err }, 'could not end the previous session on sign-in');
  }
}

export interface AuthController {
  login(body: LoginRequest, req: AuthRequest): Promise<HttpResult<SessionView | ErrorBody>>;
  session(token: string | null): Promise<HttpResult<SessionView | ErrorBody>>;
  logout(
    token: string | null,
    log: Logger,
    trail?: AuthTrail,
  ): Promise<HttpResult<null | ErrorBody>>;
  methods(): HttpResult<AuthMethods>;
}

function toWire(s: SessionDetails, role: WorkspaceRole | null): SessionView {
  return {
    user: { id: s.user.id, email: s.user.email, display_name: s.user.displayName },
    method: s.method,
    created_at: s.createdAt.toISOString(),
    expires_at: s.expiresAt.toISOString(),
    idle_timeout_seconds: s.idleSeconds,
    ...(role === null ? {} : { workspace_role: role }),
  };
}

// Answers that set or show a session must never be cached by anything in between.
const NO_STORE = { 'cache-control': 'no-store' };

export function createAuthController(
  service: LoginService,
  methods: AuthMethods,
  opts: {
    /** Absent under graded, which has no login route anyway. */
    readonly events?: SecurityEventSink;
    readonly now?: () => number;
    /** The member's workspace role, for the console's default view (REQ-359); null for none. */
    readonly roleOf?: (userId: string) => Promise<WorkspaceRole | null>;
    /** Where a failed role lookup is noted; the answer goes out without the role. */
    readonly log?: Logger;
  } = {},
): AuthController {
  const now = opts.now ?? Date.now;
  // The role only picks the console's default view, so a failed lookup must never cost a
  // sign-in that has already committed its session: the answer just goes out without it.
  const roleOf = async (userId: string, log?: Logger): Promise<WorkspaceRole | null> => {
    if (opts.roleOf === undefined) return null;
    try {
      return await opts.roleOf(userId);
    } catch (err) {
      (log ?? opts.log)?.warn({ err, user_id: userId }, 'could not read the workspace role');
      return null;
    }
  };
  return {
    methods: () => ({ status: SUCCESS_STATUS.authMethods, body: methods, headers: NO_STORE }),
    async login(body, req) {
      const res = await service.login({
        ...body,
        userAgent: req.userAgent,
        address: addressBucket(req.ip),
        ...(req.trail === undefined ? {} : { trail: req.trail }),
      });
      if (!res.ok) {
        for (const note of res.notes) {
          opts.events?.record(req, note.event, {
            reason: note.reason,
            account_ref: res.accountRef,
            ...(note.userId === undefined ? {} : { user_id: note.userId }),
          });
        }
        const failed = toErrorResult(res.error);
        if (res.retryAfterSeconds === undefined) return failed;
        return {
          ...failed,
          headers: { ...NO_STORE, 'retry-after': String(res.retryAfterSeconds) },
        };
      }
      const { session, sessionId, token } = res.value;
      await endPriorSession(service, req.priorToken, req.log, req.trail);
      // Ids only: never the email, the token or anything typed in.
      req.log.info({ user_id: session.user.id, session_id: sessionId }, 'signed in');
      return {
        status: SUCCESS_STATUS.login,
        body: toWire(session, await roleOf(session.user.id, req.log)),
        headers: {
          ...NO_STORE,
          ...runEventSessionHeaders(sessionId),
          'set-cookie': sessionCookie(token, (session.expiresAt.getTime() - now()) / 1_000),
        },
      };
    },
    async session(token) {
      if (token === null) {
        return toErrorResult({ code: 'unauthorized', message: 'No active session' });
      }
      const res = await service.current(token);
      return res.ok
        ? {
            status: SUCCESS_STATUS.getSession,
            body: toWire(res.value, await roleOf(res.value.user.id)),
            headers: { ...NO_STORE, ...runEventSessionHeaders(res.value.id) },
          }
        : toErrorResult(res.error);
    },
    async logout(token, log, trail) {
      const res = token === null ? null : await service.logout(token, trail);
      if (res?.ok === true && res.value !== null) {
        log.info({ user_id: res.value.userId, session_id: res.value.sessionId }, 'signed out');
      }
      // The cookie is cleared whatever the row's state, so a stale cookie goes too.
      return {
        status: SUCCESS_STATUS.logout,
        body: null,
        headers: { ...NO_STORE, 'set-cookie': clearedSessionCookie() },
      };
    },
  };
}
