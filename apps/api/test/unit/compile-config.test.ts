import { describe, expect, it } from 'vitest';
import { ConfigError, loadApiConfig } from '../../src/config.js';

const BASE = {
  DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
  RELAY_DEMO_TOKEN: 'change-me',
};

describe('compiler config (REQ-107)', () => {
  it('REQ-107: off by default, and the api starts with no AI_API_KEY or AI_MODEL', () => {
    const c = loadApiConfig(BASE);
    expect(c.nlCompilerEnabled).toBe(false);
    expect(c.compilerAi).toBeNull();
  });

  it('REQ-107: a set AI_API_KEY is ignored while the flag is off', () => {
    expect(loadApiConfig({ ...BASE, AI_MODEL: 'm', AI_API_KEY: 'k' }).compilerAi).toBeNull();
  });

  it('REQ-107: turning it on needs AI_MODEL and AI_API_KEY, and names both, never their values', () => {
    let err: unknown;
    try {
      loadApiConfig({ ...BASE, NL_COMPILER_ENABLED: 'true' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConfigError);
    if (!(err instanceof ConfigError)) return;
    expect([...err.variables].sort()).toEqual(['AI_API_KEY', 'AI_MODEL']);
  });

  it('REQ-107: on, it carries the model settings with compiler-sized defaults', () => {
    const c = loadApiConfig({
      ...BASE,
      NL_COMPILER_ENABLED: 'true',
      AI_MODEL: 'openai/gpt-4.1-mini',
      AI_API_KEY: 'k',
    });
    expect(c.compilerAi).toEqual({
      baseUrl: 'http://localhost:9001/v1',
      model: 'openai/gpt-4.1-mini',
      apiKey: 'k',
      timeoutMs: 30_000,
      maxTokens: 4_096,
    });
  });
});
