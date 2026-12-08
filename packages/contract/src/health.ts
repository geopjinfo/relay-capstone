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
  'backup',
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

/** Where the secrets store's key comes from; `off` without RELAY_SECRETS (REQ-433). */
export const KEK_SOURCES = ['env', 'file', 'off'] as const;

/** Where this api process sends traces and errors (REQ-474): on or off and the target's kind, never a key. */
export const HealthTelemetry = z.strictObject({
  tracing: z.boolean().check(z.describe('OTEL_ENABLED on this api process')),
  otlp_preset: z
    .nullable(z.enum(['datadog', 'grafana', 'honeycomb']))
    .check(z.describe('RELAY_OTLP_PRESET; null when traces go to OTEL_EXPORTER_OTLP_ENDPOINT')),
  error_reporting: z.boolean().check(z.describe('SENTRY_DSN is set on this api process')),
  error_environment: z
    .nullable(z.string())
    .check(z.describe('The Sentry environment; null with error reporting off')),
});
export type HealthTelemetry = z.infer<typeof HealthTelemetry>;

/** The answering api process (REQ-433): facts, not checks, so they carry no status. */
export const HealthInstance = z.strictObject({
  version: z
    .nullable(z.string())
    .check(z.describe('RELAY_VERSION as the deployment set it; null when unset')),
  profile: z.enum(['graded', 'production']),
  started_at: Timestamp.check(z.describe('When this api process started')),
  uptime_seconds: z.int().check(z.minimum(0)),
  secrets_kek: z.enum(KEK_SOURCES),
  previous_keks: z
    .int()
    .check(z.minimum(0), z.describe('Older KEKs still accepted for opening, during a rotation')),
  // Optional, so a newer client reads an api from before REQ-474.
  telemetry: z.optional(HealthTelemetry),
});
export type HealthInstance = z.infer<typeof HealthInstance>;

/** `GET /ops/health` (REQ-375): the worst check is the top status, and `off` counts as `ok`. */
export const SystemHealth = z.strictObject({
  status: z.enum(['ok', 'warn', 'fail']),
  checked_at: Timestamp.check(z.describe("The api host's clock when the checks ran")),
  checks: z.array(SystemHealthCheck),
  // Optional, so a newer client reads an api from before REQ-433.
  instance: z.optional(HealthInstance),
});
export type SystemHealth = z.infer<typeof SystemHealth>;
