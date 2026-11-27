import { pino, type Logger } from 'pino';
import type { LogLevel } from '../config.js';

export type { Logger } from 'pino';

/** The one placeholder for redacted values, in logs and in API responses alike (SAD 11). */
export const REDACTED = '[Redacted]';

// SAD section 11. A pino `*` matches exactly one level, hence the nested paths.
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers["x-relay-secret"]',
  'headers.authorization',
  'headers["x-relay-secret"]',
  'trigger.secret',
  '*.trigger.secret',
  '*.*.trigger.secret',
  'aiApiKey',
  '*.aiApiKey',
  'relayDemoToken',
  '*.relayDemoToken',
  // Postgres puts up to ~30 characters of the offending JSON in an error's `where`.
  'err.where',
];

/** The process's one root logger; Fastify derives a child per request. */
export function createLogger(config: { readonly level: LogLevel }): Logger {
  return pino({
    level: config.level,
    base: { service: 'relay-api' },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACT_PATHS, censor: REDACTED },
  });
}
