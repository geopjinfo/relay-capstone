import { z } from 'zod';

/** `PUT /workflows/{id}/intake-hold` (REQ-385): the reason is shown to whoever looks next. */
export const IntakeHoldRequest = z.strictObject({
  reason: z.string().min(1).max(200).optional(),
});
export type IntakeHoldRequest = z.infer<typeof IntakeHoldRequest>;

/** A workflow's intake hold as it stands; the hold fields are null when it isn't held. */
export const IntakeHoldState = z.strictObject({
  held: z.boolean(),
  held_at: z.string().nullable(),
  /** The user's or key's id that placed it, or the kind of caller. */
  held_by: z.string().nullable(),
  reason: z.string().nullable(),
  /**
   * After a PUT: the ready runs this call parked. On a GET: every run waiting on the hold,
   * counted no further than RELAY_MAX_HELD_RUNS.
   */
  runs_held: z.number().int().nonnegative(),
});
export type IntakeHoldState = z.infer<typeof IntakeHoldState>;

/** `DELETE /workflows/{id}/intake-hold`: how many held runs went back to the queue. */
export const IntakeHoldReleased = z.strictObject({
  held: z.literal(false),
  runs_released: z.number().int().nonnegative(),
});
export type IntakeHoldReleased = z.infer<typeof IntakeHoldReleased>;
