import { pino, type DestinationStream, type Logger } from 'pino';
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
  // Every header of an http node, credential or not: a log line is never the place to read them.
  'nodes[*].params.headers',
  '*.nodes[*].params.headers',
  '*.*.nodes[*].params.headers',
  // Postgres puts up to ~30 characters of the offending JSON in an error's `where`.
  'err.where',
];

/**
 * The process's one root logger; Fastify derives a child per request. `destination` is stdout
 * unless a test captures the lines.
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
  };
  return destination === undefined ? pino(options) : pino(options, destination);
}
