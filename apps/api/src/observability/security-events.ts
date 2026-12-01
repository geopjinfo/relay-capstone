/**
 * Every auth failure the api sees, as one log line and one counter sample (REQ-216). The client
 * gets the same 401 or 403 whatever the reason; the reason is for the operator only.
 */
export const SECURITY_EVENTS = [
  'login_failed',
  'login_locked',
  'login_throttled',
  'api_key_rejected',
  'api_key_forbidden',
  'bearer_rejected',
  'session_rejected',
  'session_forbidden',
  'csrf_rejected',
  // A wrong X-Relay-Secret or webhook signature, and any 429 (REQ-276, ASVS 16.3.1 and 16.3.3).
  'webhook_rejected',
  'rate_limited',
] as const;
export type SecurityEvent = (typeof SECURITY_EVENTS)[number];

/** Ids only. Never an email, password, code, token or key: the type has no field for one. */
export interface SecurityEventFields {
  readonly reason: string;
  readonly user_id?: string;
  readonly api_key_id?: string;
  /** The first 16 hex characters of the login email's SHA-256, to group attempts on one account. */
  readonly account_ref?: string;
  /** The webhook's workflow, for webhook_rejected: only a known webhook workflow reaches it. */
  readonly workflow_id?: string;
}

/**
 * Events a single client can raise once per request at flood rates. Their counter counts every
 * one; their log lines are capped per event and reason per minute per process, so a flood can't
 * bury the access log (REQ-276).
 */
const SAMPLED: ReadonlySet<SecurityEvent> = new Set(['rate_limited', 'webhook_rejected']);
export const SAMPLED_LINES_PER_MINUTE = 10;

export interface SecurityEventSink {
  record(
    req: { readonly ip: string; readonly log: { warn(obj: object, msg: string): void } },
    event: SecurityEvent,
    fields: SecurityEventFields,
  ): void;
}

export function createSecurityEvents(
  metrics: { securityEvent(event: SecurityEvent): void } | undefined,
  now: () => number = Date.now,
): SecurityEventSink {
  const windows = new Map<string, { minute: number; lines: number }>();
  /** How many lines the window drops: 0 to log this one, -1 to drop it, n to log it after n. */
  const admit = (event: SecurityEvent, fields: SecurityEventFields): number => {
    if (!SAMPLED.has(event)) return 0;
    // Bounded keys: a fixed scope or an error code, and only a known webhook workflow's id, so
    // noise against one workflow can't hide a slow guess at another.
    const key = `${event}:${fields.reason}:${fields.workflow_id ?? ''}`;
    const minute = Math.floor(now() / 60_000);
    const w = windows.get(key);
    if (w === undefined || w.minute !== minute) {
      windows.set(key, { minute, lines: 1 });
      return w === undefined ? 0 : Math.max(0, w.lines - SAMPLED_LINES_PER_MINUTE);
    }
    w.lines += 1;
    return w.lines <= SAMPLED_LINES_PER_MINUTE ? 0 : -1;
  };
  return {
    record(req, event, fields) {
      metrics?.securityEvent(event);
      const dropped = admit(event, fields);
      if (dropped < 0) return;
      // The first line of a new minute says how many the last one left out.
      if (dropped > 0) {
        req.log.warn(
          { security_event: event, ...fields, suppressed: dropped },
          'security event lines suppressed in the last minute',
        );
      }
      // warn, not info: a burst of these is what an operator alerts on.
      req.log.warn({ security_event: event, client_ip: req.ip, ...fields }, 'security event');
    },
  };
}
