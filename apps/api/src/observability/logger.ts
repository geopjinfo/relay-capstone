import { pino, type DestinationStream, type Logger } from 'pino';
import type { LogLevel } from '../config.js';
import { logContextMixin } from './log-context.js';

export type { Logger } from 'pino';

/** The one placeholder for redacted values, in logs and in API responses alike (SAD 11). */
export const REDACTED = '[Redacted]';

// SAD section 11, the same list as the worker's. A pino `*` matches exactly one level, hence the
// nested paths.
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers["x-relay-secret"]',
  'headers.authorization',
  'headers["x-relay-secret"]',
  '*.headers.authorization',
  '*.headers["x-relay-secret"]',
  'authorization',
  '*.authorization',
  'trigger.secret',
  '*.trigger.secret',
  '*.*.trigger.secret',
  'secret',
  '*.secret',
  'apiKey',
  '*.apiKey',
  'aiApiKey',
  '*.aiApiKey',
  'relayDemoToken',
  '*.relayDemoToken',
  'password',
  '*.password',
  // Postgres puts up to ~30 characters of the offending JSON in an error's `where`.
  'err.where',
];

/**
 * The process's one root logger; Fastify derives a child per request. `destination` is for
 * tests that read the lines back; the default is stdout.
 */
export function createLogger(
  config: { readonly level: LogLevel },
  destination?: DestinationStream,
): Logger {
  const options = {
    level: config.level,
    base: { service: 'relay-api' },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACT_PATHS, censor: REDACTED },
    mixin: logContextMixin,
  };
  return destination === undefined ? pino(options) : pino(options, destination);
}
