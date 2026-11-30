import { z } from 'zod';
import { Timestamp } from './common.js';

// Schedules (REQ-233): production profile routes, so the graded OpenAPI keeps v1.

/** `GET /workflows/{id}/schedule` and the pause and resume answers. */
export const Schedule = z.strictObject({
  workflow_id: z.string(),
  cron: z.string().describe('Five fields, read in `timezone`'),
  timezone: z.string().describe('IANA zone; UTC when the trigger names none'),
  overlap: z.enum(['skip', 'allow']),
  catch_up: z.enum(['once', 'none']),
  paused: z.boolean(),
  next_fire_at: Timestamp.nullable().describe('Null once the cron has no further occurrence'),
  last_fired_at: Timestamp.nullable(),
});
export type Schedule = z.infer<typeof Schedule>;
