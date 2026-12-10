import { pino, type DestinationStream, type Logger, type LevelWithSilent } from 'pino';

// The caller's virtual key and the upstream key never reach a log line.
export const REDACT_PATHS = [
  'req.headers.authorization',
  'headers.authorization',
  'authorization',
  '*.authorization',
  'apiKey',
  '*.apiKey',
  // A caller's own provider key (REQ-653).
  'req.headers["x-prism-provider-key"]',
  'headers["x-prism-provider-key"]',
  '["x-prism-provider-key"]',
  '*["x-prism-provider-key"]',
  'providerKey',
  '*.providerKey',
];

export function createLogger(level: LevelWithSilent, destination?: DestinationStream): Logger {
  return pino(
    {
      level,
      base: { service: 'prism-lite' },
      redact: { paths: REDACT_PATHS, censor: '[Redacted]' },
    },
    destination,
  );
}
