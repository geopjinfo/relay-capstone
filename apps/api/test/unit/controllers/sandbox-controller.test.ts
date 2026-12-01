import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { createSandboxController } from '../../../src/controllers/sandbox-controller.js';

const log = pino({ level: 'silent' });
const definition = {
  id: 'wf_sim',
  name: 'sim',
  trigger: { type: 'manual' as const },
  entry: 'n',
  limits: { max_steps: 3, timeout_seconds: 60, max_ai_tokens: 0 },
  nodes: [],
};

describe('sandbox controller (REQ-333)', () => {
  it('REQ-333: a busy simulator answers 429 rate_limited with Retry-After: 1', async () => {
    const controller = createSandboxController({
      simulate: () =>
        Promise.resolve({
          ok: false,
          error: { code: 'rate_limited', message: 'busy', retryAfterSeconds: 1 },
        }),
    });
    const res = await controller.simulate({ definition }, log);
    expect(res.status).toBe(429);
    expect(res.headers?.['retry-after']).toBe('1');
    expect(res.body).toMatchObject({ error: { code: 'rate_limited' } });
  });

  it('REQ-333: events go out as one JSON line each, ending with a newline', async () => {
    const controller = createSandboxController({
      simulate: () =>
        Promise.resolve({
          ok: true,
          value: [{ type: 'end', status: 'succeeded', steps_executed: 0, at_ms: 0 }],
        }),
    });
    const res = await controller.simulate({ definition }, log);
    expect(res.status).toBe(200);
    expect(res.headers?.['content-type']).toBe('application/x-ndjson; charset=utf-8');
    expect(res.body).toBe('{"type":"end","status":"succeeded","steps_executed":0,"at_ms":0}\n');
  });
});
