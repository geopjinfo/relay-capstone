import { reportFromLog, type ErrorReporter } from '@relay/clients';
import { pino, type DestinationStream, type Logger, type LoggerOptions } from 'pino';
import type { LogLevel } from '../config.js';
import { logContextMixin } from './log-context.js';

export type { Logger } from 'pino';

/** The one placeholder for redacted values, in logs and in API responses alike (SAD 11). */
export const REDACTED = '[Redacted]';

// SAD section 11, the same list as the worker's (a tooling test keeps them equal). A pino `*` matches exactly one level, hence the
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
  // Every header of an http node, credential or not: a log line is never the place to read them.
  'nodes[*].params.headers',
  '*.nodes[*].params.headers',
  '*.*.nodes[*].params.headers',
  'password',
  '*.password',
  // Postgres puts up to ~30 characters of the offending JSON in an error's `where`.
  'err.where',
  // A visitor's own model key on the add-on routes (REQ-653): used for one call, logged never.
  'req.headers["x-relay-provider-key"]',
  'headers["x-relay-provider-key"]',
  '*.headers["x-relay-provider-key"]',
  'providerKey',
  '*.providerKey',
];

/**
 * The process's one root logger; Fastify derives a child per request. `destination` is for
 * tests that read the lines back; the default is stdout.
 */
export function createLogger(
  config: { readonly level: LogLevel },
  destination?: DestinationStream,
  reporter?: ErrorReporter | null,
): Logger {
  const options: LoggerOptions = {
    level: config.level,
    base: { service: 'relay-api' },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACT_PATHS, censor: REDACTED },
    mixin: logContextMixin,
    // Every error or fatal line that carries an `err` also goes to Sentry when it is on (REQ-474).
    ...(reporter === undefined || reporter === null
      ? {}
      : {
          hooks: {
            logMethod(args, method, level) {
              try {
                const found = reportFromLog(args, level, {
                  ...this.bindings(),
                  ...logContextMixin({}, level, this),
                });
                if (found !== null) reporter.capture(found.err, found.report);
              } catch {
                // Reporting is best effort: a failure there must never cost the log line itself.
              }
              method.apply(this, args);
            },
          },
        }),
  };
  return destination === undefined ? pino(options) : pino(options, destination);
}
