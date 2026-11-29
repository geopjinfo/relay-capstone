import type { AuthMethods, ErrorBody, LoginRequest, SessionView } from '@relay/contract';
import { clearedSessionCookie, sessionCookie } from '../lib/session-token.js';
import type { Logger } from '../observability/logger.js';
import type { LoginService, SessionDetails } from '../services/login-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface AuthController {
  login(
    body: LoginRequest,
    userAgent: string | null,
    log: Logger,
  ): Promise<HttpResult<SessionView | ErrorBody>>;
  session(token: string | null): Promise<HttpResult<SessionView | ErrorBody>>;
  logout(token: string | null, log: Logger): Promise<HttpResult<null | ErrorBody>>;
  methods(): HttpResult<AuthMethods>;
}

function toWire(s: SessionDetails): SessionView {
  return {
    user: { id: s.user.id, email: s.user.email, display_name: s.user.displayName },
    method: s.method,
    created_at: s.createdAt.toISOString(),
    expires_at: s.expiresAt.toISOString(),
    idle_timeout_seconds: s.idleSeconds,
  };
}

// Answers that set or show a session must never be cached by anything in between.
const NO_STORE = { 'cache-control': 'no-store' };

export function createAuthController(
  service: LoginService,
  methods: AuthMethods,
  now: () => number = Date.now,
): AuthController {
  return {
    methods: () => ({ status: SUCCESS_STATUS.authMethods, body: methods, headers: NO_STORE }),
    async login(body, userAgent, log) {
      const res = await service.login({ ...body, userAgent });
      if (!res.ok) return toErrorResult(res.error);
      const { session, sessionId, token } = res.value;
      // Ids only: never the email, the token or anything typed in.
      log.info({ user_id: session.user.id, session_id: sessionId }, 'signed in');
      return {
        status: SUCCESS_STATUS.login,
        body: toWire(session),
        headers: {
          ...NO_STORE,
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
        ? { status: SUCCESS_STATUS.getSession, body: toWire(res.value), headers: NO_STORE }
        : toErrorResult(res.error);
    },
    async logout(token, log) {
      const res = token === null ? null : await service.logout(token);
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
