import { describe, expect, it } from 'vitest';
import { REDACT_PATHS as API_PATHS } from '../../../apps/api/src/observability/logger.js';
import { REDACT_PATHS as WORKER_PATHS } from '../../../apps/worker/src/observability/logger.js';

describe('log redaction parity', () => {
  it('REQ-021: the api and worker loggers redact the same paths', () => {
    expect([...WORKER_PATHS].sort()).toEqual([...API_PATHS].sort());
  });
});
