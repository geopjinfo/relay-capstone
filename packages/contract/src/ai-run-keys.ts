import { z } from 'zod';
import { Timestamp } from './common.js';

/**
 * The name a run key is sealed under, with its generation as the version. Secret names start
 * with a letter, so no secret version shares its binding (REQ-416, D-1529).
 */
export const RUN_KEY_SEAL_NAME = '@run_key';

/** A workspace's gateway run key as the api shows it: never the key (REQ-416). */
export const AiRunKey = z.strictObject({
  keyId: z.string().describe("The gateway's id for the key: run: and the workspace id"),
  generation: z.int().min(1).describe('Counts the mints: each one replaces the key before it'),
  mintedAt: Timestamp,
});
export type AiRunKey = z.infer<typeof AiRunKey>;
