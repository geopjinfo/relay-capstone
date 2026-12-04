/** A durable cursor uses decimal strings to preserve 64-bit ids. */
export interface RunEventPosition {
  readonly xactId: string;
  readonly eventId: string;
}

export interface EventReference {
  readonly position: RunEventPosition;
  readonly workspaceId: string;
  readonly runId: string;
  readonly workflowId: string;
}

/** The run feed carries references and transition metadata for SSE. */
export interface RunEvent<Status extends string> extends EventReference {
  readonly seq: number;
  readonly fromStatus: Status | null;
  readonly toStatus: Status;
  readonly currentNodeId: string | null;
  readonly errorCode: string | null;
  readonly createdAt: Date;
}

export interface EventBus<Event extends EventReference> {
  /** Reads committed events in cursor order. The reader advances its cursor after delivery. */
  after(position: RunEventPosition, limit: number): Promise<Event[]>;
  head(): Promise<RunEventPosition>;
  /** Replay and cursor validation are confined to the workspace bound by the caller. */
  replay(position: RunEventPosition, limit: number): Promise<Event[]>;
  exists(position: RunEventPosition): Promise<boolean>;
}

export interface WakeHooks {
  /** A payload-free hint on job readiness and after each reconnect, so polling catches up. */
  readonly onNotify: () => void;
  readonly onUp: () => void;
  readonly onDown: (err: unknown, retryInMs: number) => void;
}

export interface WakeSession {
  stop(): Promise<void>;
}

export type JobWake = (hooks: WakeHooks) => WakeSession;

export type RateScope = 'hook_ip' | 'hook_workflow' | 'api_key';

export type RateVerdict =
  { readonly allowed: true } | { readonly allowed: false; readonly retryAfterSeconds: number };

export interface RateLimiter {
  /** Counts one request against the scope's fixed-window quota. */
  check(scope: RateScope, id: string): Promise<RateVerdict>;
}

export interface RateHit {
  readonly hits: number;
  readonly windowLeftSeconds: number;
}

export interface RateLimitBuckets {
  /** Counts the hit and resets an expired window atomically across replicas. */
  hit(scope: RateScope, id: string, windowSeconds: number): Promise<RateHit>;
  /** Deletes up to the given number of buckets idle past the cutoff. */
  sweep(olderThanSeconds: number, limit: number): Promise<number>;
}
