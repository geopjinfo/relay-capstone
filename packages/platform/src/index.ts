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
  /**
   * The WAL timeline the event was written on, when the feed knows it. A point-in-time restore
   * moves to a new one and can reuse positions, so an ID derived from a position adds it.
   */
  readonly timeline?: number;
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

/**
 * `session` counts a signed-in user's requests in multi mode (REQ-787), keyed by user id; `org`
 * counts every platform request an org's sessions and keys make (REQ-756), keyed by org id.
 */
export type RateScope = 'hook_ip' | 'hook_workflow' | 'api_key' | 'session' | 'org';
/** Sign-up attempts per address and per network (REQ-724); counted over an hour, not a minute. */
export type SignupRateScope = 'signup_ip' | 'signup_net';
export type BucketScope = RateScope | SignupRateScope;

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
  hit(scope: BucketScope, id: string, windowSeconds: number): Promise<RateHit>;
  /** Deletes up to the given number of buckets idle past the cutoff. */
  sweep(olderThanSeconds: number, limit: number): Promise<number>;
}

/** Synchronous cache for process-local lookups. The caller owns the source of truth. */
export interface Cache<Value> {
  /** A missing or expired entry returns undefined. */
  get(key: string): Value | undefined;
  /** Replaces the value and its TTL. Omit the TTL for no expiry, or pass 0 to expire immediately. */
  put(key: string, value: Value, ttlMs?: number): void;
  /** Removing a missing key succeeds. */
  invalidate(key: string): void;
}

export interface ObjectStore {
  /** Stores a snapshot of the bytes, replacing any existing object with this key. */
  put(key: string, bytes: Uint8Array): Promise<void>;
  /** Returns an independent copy of the bytes, or undefined if the key is absent. */
  get(key: string): Promise<Uint8Array | undefined>;
  /** Removing a missing key succeeds. */
  delete(key: string): Promise<void>;
  /** Returns matching keys in lexicographic order. Omit the prefix to list all keys. */
  list(prefix?: string): Promise<string[]>;
}
