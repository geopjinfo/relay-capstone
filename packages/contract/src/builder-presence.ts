import { z } from 'zod';

/**
 * `PUT /workflows/{id}/builder/lock` (REQ-330): take or extend the soft edit lock. Without
 * `take_over`, a lock someone else holds stays theirs and the answer says who has it.
 */
export const BuilderLockRequest = z.strictObject({
  take_over: z.boolean().optional(),
});
export type BuilderLockRequest = z.infer<typeof BuilderLockRequest>;

export const BuilderViewer = z.strictObject({
  /** The signed-in user's email, an API key's name, or "Demo token". */
  label: z.string(),
  /** True while this viewer holds the edit lock. */
  editing: z.boolean(),
  /** True for the caller itself, so a client can leave its own avatar out. */
  you: z.boolean(),
});
export type BuilderViewer = z.infer<typeof BuilderViewer>;

export const BuilderLock = z.strictObject({
  label: z.string(),
  /** True when the caller holds it. */
  yours: z.boolean(),
  expires_at: z.string(),
});
export type BuilderLock = z.infer<typeof BuilderLock>;

/** What every presence and lock call answers: who is here and who edits. */
export const BuilderPresence = z.strictObject({
  viewers: z.array(BuilderViewer),
  /** Null when nobody edits, or the last editor stopped long enough ago that it expired. */
  lock: BuilderLock.nullable(),
  /**
   * True on the caller's first heartbeat after someone took the lock over from it, so its tab
   * can say so instead of quietly carrying on. Later heartbeats say false.
   */
  taken_from_you: z.boolean(),
  /** Send a presence heartbeat at least this often, or drop out of everyone else's list. */
  heartbeat_seconds: z.int().positive(),
});
export type BuilderPresence = z.infer<typeof BuilderPresence>;
