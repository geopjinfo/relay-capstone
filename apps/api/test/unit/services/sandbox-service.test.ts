import { readFileSync } from 'node:fs';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { loadCatalog } from '@relay/engine';
import { createSandboxService } from '../../../src/services/sandbox-service.js';

const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const log = pino({ level: 'silent' });
const definition = {
  id: 'wf_sim',
  name: 'sim',
  trigger: { type: 'manual' as const },
  entry: 'n',
  limits: { max_steps: 3, timeout_seconds: 60, max_ai_tokens: 0 },
  nodes: [
    { id: 'n', type: 'notify', params: { channel: 'chat', to: '#x', message: 'hi' }, next: null },
  ],
};

describe('sandbox service (REQ-333)', () => {
  it('REQ-333: refuses past its concurrency limit with rate_limited and Retry-After, then frees the slot', async () => {
    const service = createSandboxService({
      catalog,
      workflows: { validate: () => ({ errors: [], warnings: [], lint: [] }) },
      concurrency: 1,
    });
    const first = service.simulate({ definition }, log);
    // Let the first reach its own turn of the event loop, as a separate request would.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const second = await service.simulate({ definition }, log);
    expect(second).toMatchObject({
      ok: false,
      error: { code: 'rate_limited', retryAfterSeconds: 1 },
    });
    expect((await first).ok).toBe(true);
    expect((await service.simulate({ definition }, log)).ok).toBe(true);
  });

  it("REQ-333: a definition publish would refuse gets publish's first error and every detail", async () => {
    const errors = [
      { code: 'dangling_reference' as const, path: 'nodes.0.next', message: 'no node ghost' },
      { code: 'unknown_param' as const, path: 'nodes.0.params.x', message: 'x' },
    ];
    const service = createSandboxService({
      catalog,
      workflows: { validate: () => ({ errors, warnings: [], lint: [] }) },
    });
    expect(await service.simulate({ definition }, log)).toEqual({
      ok: false,
      error: { code: 'dangling_reference', message: 'no node ghost', details: errors },
    });
  });

  it('REQ-333: a stop_after that names no node is 400 rather than silently running to the end', async () => {
    const service = createSandboxService({
      catalog,
      workflows: { validate: () => ({ errors: [], warnings: [], lint: [] }) },
    });
    expect(await service.simulate({ definition, stop_after: 'ghost' }, log)).toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
  });
});
