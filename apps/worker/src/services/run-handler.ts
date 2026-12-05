import type { Lease } from '@relay/engine';
import type { Logger } from '../observability/logger.js';

// Declared with the RunHandler contract the step service implements; the runner implements `exclusive` and imports this as a type.
export interface ExclusiveOptions<T> {
  /**
   * The checkpoint ends the lease: once it succeeds, no queued beat may run. A predicate decides
   * from the result, for a checkpoint that only sometimes ends it (a cancel read at the fence).
   */
  readonly final?: boolean | ((result: T) => boolean);
}

export interface RunHandlerContext {
  /** Aborted on lease loss and shutdown; pass it to every outbound call. */
  readonly signal: AbortSignal;
  /** Bound to run_id, lease_version and worker_id. */
  readonly log: Logger;
  /**
   * Wrap every checkpoint transaction in this, so no heartbeat runs alongside it. Pass
   * `final: true` on the checkpoint that parks, finishes or releases the job.
   */
  readonly exclusive: <T>(fn: () => Promise<T>, options?: ExclusiveOptions<T>) => Promise<T>;
}

/**
 * Drives one claimed run until it parks, ends or releases its job. Its last checkpoint ends the
 * lease; the runner then stops the heartbeat.
 */
export type RunHandler = (lease: Lease, ctx: RunHandlerContext) => Promise<void>;
