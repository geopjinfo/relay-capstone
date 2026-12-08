import type { Actor } from './permissions.js';

/** Who did an audited action and through what (REQ-215); the columns of `audit_events`. */
export interface AuditSource {
  readonly actorType: 'user' | 'api_key' | 'demo_token' | 'system';
  /** The user or key id; null for the demo token and the system. */
  readonly actorId: string | null;
  readonly channel: 'console' | 'api' | 'cli' | 'scheduler' | 'system';
  readonly requestId: string | null;
  /** The request's OpenTelemetry trace, when tracing is on. */
  readonly traceId: string | null;
  /**
   * The commit a Git deploy names in Relay-Git-Commit (REQ-504). Not a column: only workflow
   * writes read it, and only with RELAY_GIT_WORKFLOWS on.
   */
  readonly gitCommit?: string;
  /** The pull request a Git deploy names in Relay-Git-Pull-Request (REQ-506); only with a commit. */
  readonly gitPullRequest?: string;
}

/** A request's ids, for an auth row; who acted is known only once a sign-in succeeds (D-303). */
export type AuthTrail = Pick<AuditSource, 'requestId' | 'traceId'>;

const TRACE_ID = /^[0-9a-f]{32}$/;

/**
 * A platform request's source. A session is the console's cookie, so its channel is the console;
 * a key or the demo token is a bearer caller, so the api. A request with no actor never reaches
 * an audited service, but would be recorded as the system rather than as anyone.
 */
export function auditSourceOf(
  actor: Actor | undefined,
  requestId: string | null,
  traceId: string | null,
): AuditSource {
  const ids = {
    requestId,
    // An all-zero or malformed id is no trace; the column's CHECK would refuse it anyway.
    traceId: traceId !== null && TRACE_ID.test(traceId) && /[^0]/.test(traceId) ? traceId : null,
  };
  if (actor === undefined) return { actorType: 'system', actorId: null, channel: 'api', ...ids };
  switch (actor.kind) {
    case 'session':
      return { actorType: 'user', actorId: actor.userId, channel: 'console', ...ids };
    case 'api_key':
      return { actorType: 'api_key', actorId: actor.keyId, channel: 'api', ...ids };
    case 'demo_token':
      return { actorType: 'demo_token', actorId: null, channel: 'api', ...ids };
  }
}

/** The operator's command-line tools, run with the owner's database URL. */
export const CLI_SOURCE: AuditSource = {
  actorType: 'system',
  actorId: null,
  channel: 'cli',
  requestId: null,
  traceId: null,
};

/** The api's scheduler firing a schedule occurrence (REQ-233); no request, no person. */
export const SCHEDULER_SOURCE: AuditSource = {
  actorType: 'system',
  actorId: null,
  channel: 'scheduler',
  requestId: null,
  traceId: null,
};

/** Failure routing starting a failed run's handler (REQ-238); no request, no person. */
export const FAILURE_ROUTER_SOURCE: AuditSource = {
  actorType: 'system',
  actorId: null,
  channel: 'system',
  requestId: null,
  traceId: null,
};

/** The child-run router (REQ-285): a parent's call_workflow step started it, not a person. */
export const CHILD_RUN_SOURCE: AuditSource = {
  actorType: 'system',
  actorId: null,
  channel: 'system',
  requestId: null,
  traceId: null,
};
