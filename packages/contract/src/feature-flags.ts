import * as z from 'zod/mini';
import { RELAY_PROFILES } from './relay-profiles.js';

export const GRADED_POLICIES = ['settable', 'forced_off'] as const;
export const FLAG_SOURCES = ['default', 'env'] as const;

const flagMetadata = {
  name: z.string(),
  graded: z.enum(GRADED_POLICIES),
  description: z.string(),
};

export const ResolvedFlag = z.strictObject({
  name: flagMetadata.name,
  value: z.boolean(),
  source: z.enum(FLAG_SOURCES),
  graded: flagMetadata.graded,
  description: flagMetadata.description,
});
export type ResolvedFlag = z.infer<typeof ResolvedFlag>;

/** The resolved flags of the API process. */
export const FlagsResponse = z.strictObject({
  profile: z.enum(RELAY_PROFILES),
  flags: z.array(ResolvedFlag),
  /**
   * ENGINE_MAX_STEPS_CEILING: the engine stops a run here whatever its own max_steps (REQ-373).
   * Optional so a console still boots against an api that predates it (D-2923).
   */
  step_ceiling: z.optional(z.int().check(z.minimum(1))),
});
export type FlagsResponse = z.infer<typeof FlagsResponse>;

const FeatureFlagMetadata = z.strictObject({
  ...flagMetadata,
  default: z.boolean(),
});
export type FeatureFlagMetadata = z.infer<typeof FeatureFlagMetadata>;

/** `GET /admin/features` reports the production API flags and their registry metadata. */
export const FeatureFlagsResponse = z.strictObject({
  profile: z.literal('production'),
  flags: FlagsResponse.shape.flags,
  registry: z.array(FeatureFlagMetadata),
});
export type FeatureFlagsResponse = z.infer<typeof FeatureFlagsResponse>;
