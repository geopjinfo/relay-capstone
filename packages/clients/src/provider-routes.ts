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
  /**
   * Answers at temperature 0 may come from the gateway's exact-match cache when the caller asks
   * for it too (REQ-422). Absent: never cached.
   */
  cache: z.literal(true).optional(),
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
  /** Set only on a version saved with the cache on (REQ-422). */
  cache: z.literal(true).optional(),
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

/** The longest answer a route test returns (REQ-426): proof it answered, not the whole text. */
export const ROUTE_TEST_ANSWER_CHARS = 200;

/**
 * One test prompt sent through a route as the workspace's run key (REQ-426). A failed call is a
 * result too, with the gateway's error code; only a test that couldn't be sent is an error.
 */
export const RouteTestResult = z.discriminatedUnion('ok', [
  z.strictObject({
    alias: RouteAlias,
    ok: z.literal(true),
    status: z.int().min(200).max(299),
    latencyMs: z.int().min(0),
    /** The connection that answered; null if the gateway didn't name one. */
    connectionId: z.string().max(200).nullable(),
    model: z.string().max(200).nullable(),
    fallback: z.boolean(),
    answer: z.string().max(ROUTE_TEST_ANSWER_CHARS),
  }),
  z.strictObject({
    alias: RouteAlias,
    ok: z.literal(false),
    status: z.int().min(400).max(599),
    latencyMs: z.int().min(0),
    error: z.strictObject({ code: z.string().max(100), message: z.string().max(500) }),
  }),
]);
export type RouteTestResult = z.infer<typeof RouteTestResult>;

/** Bounds on a simulator's model call through a route (REQ-338), so one can't hold a large body. */
export const ROUTE_COMPLETE_MAX_MESSAGES = 32;
export const ROUTE_COMPLETE_MAX_CHARS = 65_536;
export const ROUTE_COMPLETE_MAX_TOKENS = 4_096;

/** One chat completion through a route as the workspace's run key (REQ-338). */
export const RouteCompleteRequest = z.strictObject({
  messages: z
    .array(
      z.strictObject({
        role: z.enum(['system', 'user', 'assistant']),
        content: z.string().max(ROUTE_COMPLETE_MAX_CHARS),
      }),
    )
    .min(1)
    .max(ROUTE_COMPLETE_MAX_MESSAGES),
  maxTokens: z.int().min(1).max(ROUTE_COMPLETE_MAX_TOKENS),
  temperature: z.number().min(0).max(2),
});
export type RouteCompleteRequest = z.infer<typeof RouteCompleteRequest>;

/** Its answer: the model's text and usage, or the gateway's error, as the route test reports. */
export const RouteCompleteResult = z.discriminatedUnion('ok', [
  z.strictObject({
    alias: RouteAlias,
    ok: z.literal(true),
    status: z.int().min(200).max(299),
    latencyMs: z.int().min(0),
    connectionId: z.string().max(200).nullable(),
    model: z.string().max(200).nullable(),
    fallback: z.boolean(),
    text: z.string().max(ROUTE_COMPLETE_MAX_CHARS),
    finishReason: z.string().max(100).nullable(),
    usage: z.strictObject({ prompt: z.int().min(0), completion: z.int().min(0) }),
  }),
  z.strictObject({
    alias: RouteAlias,
    ok: z.literal(false),
    status: z.int().min(400).max(599),
    latencyMs: z.int().min(0),
    error: z.strictObject({ code: z.string().max(100), message: z.string().max(500) }),
  }),
]);
export type RouteCompleteResult = z.infer<typeof RouteCompleteResult>;
