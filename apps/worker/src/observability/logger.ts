import { pino, type Logger } from 'pino';
import type { LogLevel } from '../config.js';

export type { Logger } from 'pino';

// Secret-class fields never reach a log line at any level (SAD 7 data governance, 11).
export const REDACT_PATHS = [
  'apiKey',
  '*.apiKey',
  'authorization',
  '*.authorization',
  'headers.authorization',
  'headers["x-relay-secret"]',
  'secret',
  '*.secret',
  'trigger.secret',
  '*.trigger.secret',
  'password',
  '*.password',
];

/** The process's one root logger; everything else gets a child. */
export function createLogger(config: {
  readonly level: LogLevel;
  readonly workerId: string;
}): Logger {
  return pino({
    level: config.level,
    base: { service: 'relay-worker', worker_id: config.workerId },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACT_PATHS, censor: '[redacted]' },
  });
}
