import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { UpstreamError, type AiProvider } from '@relay/engine';
import { createWindowLimiter } from '../../../src/lib/hourly-limiter.js';
import { createByokService } from '../../../src/services/byok-service.js';

const log = pino({ level: 'silent' });
const KEY = ['sk', 'unit-key-0123456789'].join('-');
const answering: AiProvider = {
  complete: (req) =>
    Promise.resolve({
      text: 'ok',
      usage: { prompt: 1, completion: 1 },
      model: req.model,
      finishReason: 'stop',
    }),
};

function service(opts: { concurrency?: number; provider?: AiProvider } = {}) {
  const keys: string[] = [];
  const svc = createByokService({
    settings: {
      models: ['openai/gpt-4o-mini', 'openai/gpt-4o'],
      callsPerHour: 10,
      concurrency: opts.concurrency ?? 2,
      timeoutMs: 1_000,
      chatMaxTokens: 256,
    },
    providerFor: (key) => {
      keys.push(key);
      return opts.provider ?? answering;
    },
    compile: undefined,
    limiter: createWindowLimiter({ limit: 10, windowMs: 3_600_000 }),
  });
  return { svc, keys };
}

describe('byok service (REQ-653)', () => {
  it('REQ-653: picks the first offered model by default and refuses one off the list', () => {
    const { svc, keys } = service();
    const on = svc.modelFor(KEY, undefined);
    expect(on.ok && on.value.model).toBe('openai/gpt-4o-mini');
    expect(keys).toEqual([KEY]);
    const off = svc.modelFor(KEY, 'anthropic/claude');
    expect(off.ok ? null : off.error.code).toBe('provider_key_required');
    expect(svc.modelFor('short', undefined).ok).toBe(false);
    expect(svc.modelFor(undefined, undefined).ok).toBe(false);
  });

  it('REQ-653: holds at most `concurrency` calls, and a slot comes back once released', () => {
    const { svc } = service({ concurrency: 1 });
    const first = svc.admit(['v1']);
    if (!first.ok) throw new Error('expected a slot');
    const second = svc.admit(['v2']);
    expect(second.ok ? null : second.error.code).toBe('queue_full');
    first.value();
    // A second release is a no-op, not a free slot.
    first.value();
    const third = svc.admit(['v2']);
    expect(third.ok).toBe(true);
    expect(svc.admit(['v3']).ok).toBe(false);
  });

  it('REQ-653: an upstream failure is reported by class, with nothing the provider sent', async () => {
    const failing: AiProvider = {
      complete: () =>
        Promise.reject(
          new UpstreamError('upstream_http', 'permanent', `bad key ${KEY}`, { status: 401 }),
        ),
    };
    const { svc } = service({ provider: failing });
    const on = svc.modelFor(KEY, undefined);
    if (!on.ok) throw new Error('expected a model');
    const res = await svc.chat(on.value, 'hi', log);
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.code).toBe('model_upstream_failed');
    expect(JSON.stringify(res.error)).not.toContain(KEY);
  });

  it('REQ-653: a server without the compiler says so', async () => {
    const { svc } = service();
    expect(svc.compilerOn).toBe(false);
    const on = svc.modelFor(KEY, undefined);
    if (!on.ok) throw new Error('expected a model');
    const res = await svc.compileDraft(on.value, 'anything', log);
    expect(res.ok ? null : res.error.code).toBe('feature_disabled');
  });
});
