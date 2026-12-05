import * as z from 'zod/mini';
import { Timestamp } from './common.js';

/** A System health status (REQ-375): `off` is a check that doesn't apply to this deployment. */
export const HEALTH_STATUSES = ['ok', 'warn', 'fail', 'off'] as const;
export const HealthStatus = z.enum(HEALTH_STATUSES);
export type HealthStatus = z.infer<typeof HealthStatus>;

export const HEALTH_CHECKS = [
  'clock',
  'leases',
  'queue',
  'retention',
  'migrations',
  'workers',
] as const;
export const HealthCheckName = z.enum(HEALTH_CHECKS);
export type HealthCheckName = z.infer<typeof HealthCheckName>;

export const SystemHealthCheck = z.strictObject({
  name: HealthCheckName,
  status: HealthStatus,
  summary: z.string().check(z.describe('One line a person can act on')),
  details: z
    .record(z.string(), z.unknown())
    .check(z.describe("The check's numbers, keyed by what they count")),
});
export type SystemHealthCheck = z.infer<typeof SystemHealthCheck>;

/** `GET /ops/health` (REQ-375): the worst check is the top status, and `off` counts as `ok`. */
export const SystemHealth = z.strictObject({
  status: z.enum(['ok', 'warn', 'fail']),
  checked_at: Timestamp.check(z.describe("The api host's clock when the checks ran")),
  checks: z.array(SystemHealthCheck),
});
export type SystemHealth = z.infer<typeof SystemHealth>;
