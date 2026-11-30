import { describe, expect, it } from 'vitest';
import { guardedDispatcher } from '../../src/compose.js';
import { loadWorkerConfig } from '../../src/config.js';

const BASE = {
  DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
  AI_MODEL: 'alpha-small',
  AI_API_KEY: 'mock-key',
};

describe('guardedDispatcher', () => {
  it('REQ-268: graded keeps undici’s default dispatcher; production gets the guard', async () => {
    expect(guardedDispatcher(loadWorkerConfig(BASE))).toBeNull();
    const guard = guardedDispatcher(loadWorkerConfig({ ...BASE, RELAY_PROFILE: 'production' }));
    expect(guard).not.toBeNull();
    await guard?.close();
  });
});
