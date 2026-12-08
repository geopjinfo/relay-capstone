import { z } from 'zod';

/**
 * `GET /runs/{runId}/wait-reason` (REQ-382, production with RELAY_CONCURRENCY_KEYS): why a due
 * run isn't being claimed, worked out when asked. Null when nothing holds it back.
 */
export const RunWaitReason = z.strictObject({
  waiting: z
    .strictObject({
      kind: z.literal('concurrency_key'),
      key: z
        .string()
        .describe("The run's concurrency key as stored (a key over 200 characters is its SHA-256)"),
      limit: z.int().positive(),
      leased: z
        .int()
        .nonnegative()
        .describe("The key's other runs that hold a lease now; at or over the limit"),
    })
    .nullable(),
});
export type RunWaitReason = z.infer<typeof RunWaitReason>;
