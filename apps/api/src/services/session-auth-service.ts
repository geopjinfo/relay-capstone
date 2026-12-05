import type { SessionRepository } from '@relay/db';
import type { Cache } from '@relay/platform';
import type { SessionVerifier } from '../lib/session-token.js';
import type { Logger } from '../observability/logger.js';
import type { SessionLifetimes } from './login-service.js';

/** `last_seen_at` moves at most once a minute per session, so a busy console isn't a hot row. */
export const SESSION_TOUCH_DEBOUNCE_SECONDS = 60;

export interface SessionAuthDeps {
  readonly sessions: Pick<SessionRepository, 'findActive' | 'touch'>;
  /** Process-local activity stamps. Session validity is read from Postgres. */
  readonly lastTouch: Cache<number>;
  readonly idleSeconds: number;
  readonly lifetimesFor?: () => Promise<SessionLifetimes>;
  readonly requiresTotpEnrolment?: SessionVerifier['requiresTotpEnrolment'];
  readonly logger: Pick<Logger, 'warn'>;
  /** For tests; Date.now otherwise. */
  readonly now?: () => number;
}

/**
 * The session lookup behind the platform hook. Every request reads the row, so a logout or a
 * revoke (deleting the row) takes effect on the next request. The idle clock moves at most
 * once a minute, so a session can outlive its idle limit by up to that minute.
 */
export function createSessionAuth(deps: SessionAuthDeps): SessionVerifier {
  const now = deps.now ?? Date.now;
  const { lastTouch } = deps;
  return {
    ...(deps.requiresTotpEnrolment === undefined
      ? {}
      : { requiresTotpEnrolment: deps.requiresTotpEnrolment }),
    async find(hash) {
      const lifetimes = await deps.lifetimesFor?.();
      const found =
        lifetimes === undefined
          ? await deps.sessions.findActive(hash, deps.idleSeconds)
          : await deps.sessions.findActive(hash, lifetimes.idleSeconds, lifetimes.absoluteSeconds);
      return found === null ? null : { sessionId: found.session.id, userId: found.user.id };
    },
    touch(sessionId) {
      const t = now();
      const prev = lastTouch.get(sessionId);
      if (prev !== undefined && t - prev < SESSION_TOUCH_DEBOUNCE_SECONDS * 1_000) return;
      lastTouch.put(sessionId, t);
      deps.sessions.touch(sessionId, SESSION_TOUCH_DEBOUNCE_SECONDS).catch((err: unknown) => {
        deps.logger.warn({ err, session_id: sessionId }, 'could not record session activity');
      });
    },
  };
}
