import { describe, expect, it } from 'vitest';
import { ConfigError, loadApiConfig, MIN_TOKEN_LENGTH } from '../../src/config.js';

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
      mode: 'direct',
      baseUrl: 'http://localhost:9001/v1',
      model: 'openai/gpt-4.1-mini',
      apiKey: 'k',
      timeoutMs: 30_000,
      maxTokens: 4_096,
      recordTo: null,
      questions: false,
    });
  });

  it('REQ-328: NL_COMPILER_QUESTIONS is off by default and turns questions on for either compiler', () => {
    const on = {
      ...BASE,
      RELAY_PROFILE: 'production',
      RELAY_DEMO_TOKEN: 'k'.repeat(MIN_TOKEN_LENGTH),
      NL_COMPILER_ENABLED: 'true',
      AI_MODEL: 'm',
      AI_API_KEY: 'k',
    };
    expect(loadApiConfig({ ...on, NL_COMPILER_QUESTIONS: 'true' }).compilerAi?.questions).toBe(
      true,
    );
    expect(loadApiConfig(on).compilerAi?.questions).toBe(false);
  });

  it('REQ-328: NL_COMPILER_QUESTIONS is refused under graded, which keeps the v1 prompt', () => {
    const graded = { ...BASE, NL_COMPILER_ENABLED: 'true', AI_MODEL: 'm', AI_API_KEY: 'k' };
    expect(variablesOf({ ...graded, NL_COMPILER_QUESTIONS: 'true' })).toEqual([
      'NL_COMPILER_QUESTIONS',
    ]);
    expect(variablesOf({ ...graded, NL_COMPILER_QUESTIONS: 'false' })).toEqual([]);
  });
});

function variablesOf(env: Record<string, string>): string[] {
  try {
    loadApiConfig(env);
  } catch (e) {
    if (e instanceof ConfigError) return [...e.variables].sort();
    throw e;
  }
  return [];
}

describe('recorded compiler answers (REQ-551)', () => {
  const PROD = {
    ...BASE,
    RELAY_DEMO_TOKEN: 'k'.repeat(MIN_TOKEN_LENGTH),
    RELAY_PROFILE: 'production',
    NL_COMPILER_ENABLED: 'true',
    AI_MODEL: 'openai/gpt-6-luna',
  };

  it('REQ-551: NL_COMPILER_AI=recorded needs NL_COMPILER_RECORDINGS_FILE but no AI_API_KEY', () => {
    expect(variablesOf({ ...PROD, NL_COMPILER_AI: 'recorded' })).toEqual([
      'NL_COMPILER_RECORDINGS_FILE',
    ]);
    const c = loadApiConfig({
      ...PROD,
      NL_COMPILER_AI: 'recorded',
      NL_COMPILER_RECORDINGS_FILE: '/data/compiler.jsonl',
    });
    expect(c.compilerAi).toEqual({
      mode: 'recorded',
      model: 'openai/gpt-6-luna',
      recordingsFile: '/data/compiler.jsonl',
      timeoutMs: 30_000,
      maxTokens: 4_096,
      questions: false,
    });
  });

  it('REQ-551: NL_COMPILER_RECORD_TO records a live compiler, and needs NL_COMPILER_AI=direct', () => {
    const c = loadApiConfig({
      ...PROD,
      AI_API_KEY: 'k',
      NL_COMPILER_RECORD_TO: '/data/compiler.jsonl',
    });
    expect(c.compilerAi?.mode === 'direct' && c.compilerAi.recordTo).toBe('/data/compiler.jsonl');
    expect(
      variablesOf({
        ...PROD,
        NL_COMPILER_AI: 'recorded',
        NL_COMPILER_RECORDINGS_FILE: '/data/a.jsonl',
        NL_COMPILER_RECORD_TO: '/data/b.jsonl',
      }),
    ).toEqual(['NL_COMPILER_RECORD_TO']);
  });

  it('REQ-551: NL_COMPILER_RECORDINGS_FILE without NL_COMPILER_AI=recorded is refused, not ignored', () => {
    expect(
      variablesOf({ ...PROD, AI_API_KEY: 'k', NL_COMPILER_RECORDINGS_FILE: '/data/a.jsonl' }),
    ).toEqual(['NL_COMPILER_RECORDINGS_FILE']);
  });

  it("REQ-551: the api reads its own names, so a worker's AI_RECORDINGS_FILE or AI_RECORD_TO in the same env is ignored, and a blank one is unset", () => {
    const shared = { ...PROD, AI_API_KEY: 'k', AI_RECORDINGS_FILE: '/a', AI_RECORD_TO: '/b' };
    expect(loadApiConfig(shared).compilerAi).toMatchObject({ mode: 'direct', recordTo: null });
    expect(
      loadApiConfig({ ...PROD, AI_API_KEY: 'k', NL_COMPILER_RECORD_TO: ' ' }).compilerAi,
    ).toMatchObject({
      recordTo: null,
    });
  });

  it('REQ-551: the graded profile refuses recorded answers and recording', () => {
    const graded = { ...BASE, NL_COMPILER_ENABLED: 'true', AI_MODEL: 'alpha-small' };
    expect(
      variablesOf({
        ...graded,
        NL_COMPILER_AI: 'recorded',
        NL_COMPILER_RECORDINGS_FILE: '/data/a.jsonl',
      }),
    ).toEqual(['NL_COMPILER_AI']);
    expect(
      variablesOf({ ...graded, AI_API_KEY: 'k', NL_COMPILER_RECORD_TO: '/data/a.jsonl' }),
    ).toEqual(['NL_COMPILER_RECORD_TO']);
  });
});
