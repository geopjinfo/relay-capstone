import { z } from 'zod';
import { DataRegion } from './provider-connections.js';

// No slash, so a route name can never be read as a `connectionId/model` selector.
export const RouteAlias = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);

const Model = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,62}$/);

export const ROUTE_MAX_STEPS = 8;
export const ROUTE_MIN_STEP_TIMEOUT_MS = 1_000;
export const ROUTE_MAX_STEP_TIMEOUT_MS = 120_000;

export const RouteStep = z.strictObject({
  // Lowercase only, as the gateway issues them, so the once-per-route check and the diff compare like for like.
  connectionId: z.uuid().regex(/^[^A-Z]*$/),
  model: Model,
  timeoutMs: z.int().min(ROUTE_MIN_STEP_TIMEOUT_MS).max(ROUTE_MAX_STEP_TIMEOUT_MS),
  /** When this step fails, try the next one; off means the call fails here. */
  fallback: z.boolean(),
});
export type RouteStep = z.infer<typeof RouteStep>;

const Steps = z
  .array(RouteStep)
  .min(1)
  .max(ROUTE_MAX_STEPS)
  .refine(
    (steps) => new Set(steps.map((s) => `${s.connectionId}/${s.model}`)).size === steps.length,
    { error: 'each connection and model may appear once' },
  );

/**
 * What every connection in the route must offer (REQ-420): data kept in one region, and no
 * retention. A step whose connection doesn't qualify is refused on save and skipped on a call.
 */
export const RouteRequires = z.strictObject({
  region: DataRegion.exclude(['global']).optional(),
  zeroRetention: z.literal(true).optional(),
});
export type RouteRequires = z.infer<typeof RouteRequires>;

export const RouteInput = z.strictObject({
  steps: Steps,
  /** Absent or empty: any connection of the workspace may serve the route. */
  requires: RouteRequires.optional(),
  /** The version this edit was made from; a newer one answers 409 instead of being overwritten. */
  expectedVersion: z.int().min(0).optional(),
});
export type RouteInput = z.infer<typeof RouteInput>;

export const RouteRetire = z.strictObject({ expectedVersion: z.int().min(1).optional() });
export type RouteRetire = z.infer<typeof RouteRetire>;

export const RouteParams = z.strictObject({ alias: RouteAlias });

const Timestamp = z.iso.datetime({ offset: true });

export const RouteVersion = z.strictObject({
  alias: RouteAlias,
  version: z.int().min(1),
  steps: z.array(RouteStep).max(ROUTE_MAX_STEPS),
  /** Set only on a version saved with requirements (REQ-420). */
  requires: RouteRequires.optional(),
  retired: z.boolean(),
  createdAt: Timestamp,
});
export type RouteVersion = z.infer<typeof RouteVersion>;

export const RouteList = z.array(RouteVersion).max(100);
export type RouteList = z.infer<typeof RouteList>;

export const RouteHistory = z.strictObject({
  alias: RouteAlias,
  versions: z.array(RouteVersion).max(1_000),
});
export type RouteHistory = z.infer<typeof RouteHistory>;

export const RouteStepChange = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('added'), index: z.int().min(0), step: RouteStep }),
  z.strictObject({ kind: z.literal('removed'), index: z.int().min(0), step: RouteStep }),
  z.strictObject({
    kind: z.literal('changed'),
    index: z.int().min(0),
    from: RouteStep,
    to: RouteStep,
  }),
  z.strictObject({
    kind: z.literal('moved'),
    from: z.int().min(0),
    to: z.int().min(0),
    step: RouteStep,
  }),
]);
export type RouteStepChange = z.infer<typeof RouteStepChange>;

export const RouteChange = z.strictObject({
  route: RouteVersion,
  previousVersion: z.int().min(1).nullable(),
  changes: z.array(RouteStepChange).max(ROUTE_MAX_STEPS * 2),
});
export type RouteChange = z.infer<typeof RouteChange>;
