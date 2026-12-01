import { z } from 'zod';

/**
 * A workspace's run retention (REQ-267, production profile): days after a run finished that it
 * is kept, then purged with its steps and approvals. Null keeps every run, the default (D-123).
 */
export const RetentionSettings = z.strictObject({
  run_retention_days: z
    .int()
    .min(1)
    .max(3650)
    .nullable()
    .describe('Days a finished run is kept, 1 to 3650; null keeps every run'),
});

export type RetentionSettings = z.infer<typeof RetentionSettings>;
