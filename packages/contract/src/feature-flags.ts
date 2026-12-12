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

/** The resolved flags of the API process, as graded serves them: v1's shape (REQ-085). */
export const GradedFlagsResponse = z.strictObject({
  profile: z.enum(RELAY_PROFILES),
  flags: z.array(ResolvedFlag),
});
export type GradedFlagsResponse = z.infer<typeof GradedFlagsResponse>;

/** The api's ENGINE_MAX_STEPS_CEILING (REQ-373); a worker set lower stops runs sooner (D-2952). */
const StepCeiling = z.int().check(z.minimum(1));

/** Production adds the step ceiling, so only the production document shows it (D-2940). */
export const ProductionFlagsResponse = z.strictObject({
  ...GradedFlagsResponse.shape,
  step_ceiling: StepCeiling,
});
export type ProductionFlagsResponse = z.infer<typeof ProductionFlagsResponse>;

/**
 * The console's parser for both profiles. The ceiling is optional so a console still boots
 * against graded or an api that predates it (D-2923).
 */
export const FlagsResponse = z.strictObject({
  ...GradedFlagsResponse.shape,
  step_ceiling: z.optional(StepCeiling),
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
