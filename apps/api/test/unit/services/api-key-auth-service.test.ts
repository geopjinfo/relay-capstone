import { describe, expect, it } from 'vitest';
import {
  createApiKeyAuth,
  TOUCH_DEBOUNCE_SECONDS,
} from '../../../src/services/api-key-auth-service.js';

function setup(touchResult: Promise<boolean> = Promise.resolve(true)) {
  let t = 1_000_000;
  const touched: string[] = [];
  const warned: unknown[] = [];
  const auth = createApiKeyAuth({
    keys: {
      findUsable: () => Promise.resolve(null),
      touch: (id, secs) => {
        expect(secs).toBe(TOUCH_DEBOUNCE_SECONDS);
        touched.push(id);
        return touchResult;
      },
    },
    env: 'test',
    servedWorkspaceId: 'ws_default',
    logger: {
      warn: (obj: unknown) => {
        warned.push(obj);
      },
    },
    now: () => t,
  });
  return { auth, touched, warned, advance: (ms: number) => (t += ms) };
}

describe('api key auth service', () => {
  it('REQ-212: a key is stamped at most once per debounce window per process', () => {
    const { auth, touched, advance } = setup();
    auth.touch('key_a');
    auth.touch('key_a');
    auth.touch('key_b');
    advance(TOUCH_DEBOUNCE_SECONDS * 1_000 - 1);
    auth.touch('key_a');
    expect(touched).toEqual(['key_a', 'key_b']);
    advance(1);
    auth.touch('key_a');
    expect(touched).toEqual(['key_a', 'key_b', 'key_a']);
  });

  it('REQ-212: a failed stamp is logged and never thrown into the request', async () => {
    const { auth, warned } = setup(Promise.reject(new Error('db down')));
    expect(() => {
      auth.touch('key_a');
    }).not.toThrow();
    await new Promise((r) => {
      setImmediate(r);
    });
    expect(warned).toEqual([expect.objectContaining({ api_key_id: 'key_a' })]);
  });
});
