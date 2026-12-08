import { z } from 'zod';
import { EvalSuiteName } from './eval-suites.js';

// The gateway's route alias rule, as AiDefaultRoute names it.
const RouteName = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
const EvalRunId = z.string().regex(/^evr_[0-9a-f-]{36}$/);

/** Routes a workspace may gate (REQ-501 part two). */
export const ROUTE_GATE_LIMIT = 100;

export const AiRouteGate = z.strictObject({
  suite: EvalSuiteName.describe('The eval suite a change of this route is scored on'),
  max_drop_points: z
    .number()
    .min(0)
    .max(100)
    .describe('How many pass-rate points a change may lose; a bigger drop is refused'),
});
export type AiRouteGate = z.infer<typeof AiRouteGate>;

const Gates = z
  .record(RouteName, AiRouteGate)
  .refine((g) => Object.keys(g).length <= ROUTE_GATE_LIMIT, {
    error: `at most ${String(ROUTE_GATE_LIMIT)} gated routes`,
  });

export const AiRouteGates = z.strictObject({
  gates: Gates.describe('Route name to the eval gate its changes must pass'),
  version: z
    .int()
    .min(0)
    .describe('The write token: send it back with a change; 0 before the first one'),
});
export type AiRouteGates = z.infer<typeof AiRouteGates>;

export const AiRouteGatesWrite = z.strictObject({ gates: Gates, version: z.int().min(0) });
export type AiRouteGatesWrite = z.infer<typeof AiRouteGatesWrite>;

/** Two finished eval runs of the gate's suite: on the version being replaced, and on the new steps. */
export const RouteChangeEvidence = z.strictObject({
  base_run: EvalRunId.describe('A run on this route at the version the change replaces'),
  head_run: EvalRunId.describe('A run on a route version with exactly the new steps'),
});
export type RouteChangeEvidence = z.infer<typeof RouteChangeEvidence>;

export const RouteChangeOverride = z.strictObject({
  reason: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .describe('Why the change goes ahead without passing its gate; kept in the audit log'),
});
export type RouteChangeOverride = z.infer<typeof RouteChangeOverride>;
