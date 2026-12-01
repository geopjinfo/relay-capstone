import { pino, type DestinationStream, type Logger, type LevelWithSilent } from 'pino';

// Bearer tokens never reach a log line.
export const REDACT_PATHS = ['req.headers.authorization', 'headers.authorization', 'authorization'];

export function createLogger(level: LevelWithSilent, destination?: DestinationStream): Logger {
  return pino(
    {
      level,
      base: { service: 'trustdesk' },
      redact: { paths: REDACT_PATHS, censor: '[Redacted]' },
    },
    destination,
  );
}
