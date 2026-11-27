import { pino, type DestinationStream, type Logger } from 'pino';
import type { LogLevel } from '../config.js';
import { logContextMixin } from './log-context.js';

export type { Logger } from 'pino';

/** The placeholder in logs and API responses alike (SAD 11, REQ-021). */
export const REDACTED = '[Redacted]';

// SAD section 11, the same list as the api's. A pino `*` matches exactly one level, hence the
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
 * The process's one root logger; everything else gets a child. `destination` is for
 * tests that read the lines back; the default is stdout.
 */
export function createLogger(
  config: { readonly level: LogLevel; readonly workerId: string },
  destination?: DestinationStream,
): Logger {
  const options = {
    level: config.level,
    base: { service: 'relay-worker', worker_id: config.workerId },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACT_PATHS, censor: REDACTED },
    mixin: logContextMixin,
  };
  return destination === undefined ? pino(options) : pino(options, destination);
}
