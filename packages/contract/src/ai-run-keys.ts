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

/** The gateway's answer to a run key mint: the key shows once (REQ-416). */
export const GatewayRunKeyMint = z.strictObject({
  keyId: z.string(),
  key: z.string().regex(/^prk_[A-Za-z0-9_-]{43}$/),
});
export type GatewayRunKeyMint = z.infer<typeof GatewayRunKeyMint>;

/** A route name as the gateway accepts it (REQ-415): never a `connectionId/model` selector. */
const RouteName = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);

/**
 * The workspace's default route (REQ-416 part four, D-1642): the route the builder gives a new AI
 * step. It never changes a published workflow; each step still names its route in `ai_routes`.
 */
export const AiDefaultRoute = z.strictObject({
  route: RouteName.nullable().describe('The route new AI steps start on, or null for none'),
  version: z
    .int()
    .min(0)
    .describe('The write token: send it back with a change; 0 before the first one'),
});
export type AiDefaultRoute = z.infer<typeof AiDefaultRoute>;

export const AiDefaultRouteWrite = z.strictObject({
  route: RouteName.nullable(),
  version: z.int().min(0),
});
export type AiDefaultRouteWrite = z.infer<typeof AiDefaultRouteWrite>;
