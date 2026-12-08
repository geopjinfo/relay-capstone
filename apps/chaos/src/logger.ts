import { pino, type DestinationStream, type LevelWithSilent, type Logger } from 'pino';

export function createLogger(
  service: string,
  level: LevelWithSilent,
  destination?: DestinationStream,
): Logger {
  return pino(
    {
      level,
      base: { service },
      redact: { paths: ['req.headers.authorization', 'authorization'], censor: '[Redacted]' },
    },
    destination,
  );
}
