import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  loadPrismConfig,
  MINILM_MODEL_SHA256,
  PRISM_ENV_SCHEMA,
} from '../../src/config.js';

const BASE = { PRISM_DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay' };

describe('prism-lite config', () => {
  it('REQ-127: needs only its own database URL and shares no variable with Relay', () => {
    const c = loadPrismConfig({ ...BASE, DATABASE_URL: 'ignored', AI_API_KEY: 'ignored' });
    expect(c.http).toEqual({ host: '127.0.0.1', port: 8_090, drainMs: 5_000 });
    expect(c.upstream.baseUrls).toEqual({
      alpha: 'http://localhost:9001/v1',
      beta: 'http://localhost:9002/v1',
    });
    expect(c.gateway).toEqual({
      attemptTimeoutMs: 30_000,
      minAttemptMs: 100,
      defaultMaxTokens: 1_024,
      holdGraceMs: 45_000,
      cacheTtlMs: 0,
      answerReplay: false,
      streamIdleMs: 15_000,
      streamMaxMs: 300_000,
      retryBaseMs: 200,
      retryCapMs: 2_000,
    });
    expect(c.sweepMs).toBe(30_000);
    expect(c.demoKey).toBeUndefined();
  });

  it('REQ-425: tracing is off unless OTEL_ENABLED=true, and the endpoint must be a url', () => {
    expect(loadPrismConfig(BASE).tracing).toEqual({
      enabled: false,
      endpoint: 'http://localhost:4318',
    });
    expect(
      loadPrismConfig({
        ...BASE,
        OTEL_ENABLED: 'true',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://jaeger:4318',
      }).tracing,
    ).toEqual({ enabled: true, endpoint: 'http://jaeger:4318' });
    expect(() => loadPrismConfig({ ...BASE, OTEL_EXPORTER_OTLP_ENDPOINT: 'jaeger' })).toThrow(
      ConfigError,
    );
    expect(() => loadPrismConfig({ ...BASE, OTEL_ENABLED: 'yes' })).toThrow(ConfigError);
  });

  it('REQ-410: the gateway refuses to start under RELAY_PROFILE=graded', () => {
    try {
      loadPrismConfig({ ...BASE, RELAY_PROFILE: 'graded' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      if (!(err instanceof ConfigError)) return;
      expect(err.variables).toEqual(['RELAY_PROFILE']);
      expect(err.message).toContain('graded');
    }
    expect(() => loadPrismConfig({ ...BASE, RELAY_PROFILE: 'staging' })).toThrow(ConfigError);
    expect(loadPrismConfig({ ...BASE, RELAY_PROFILE: 'production' }).profile).toBe('production');
    // Unset (or compose's empty string) is the add-on run beside a local stack (D-235).
    expect(loadPrismConfig(BASE).profile).toBeUndefined();
    expect(loadPrismConfig({ ...BASE, RELAY_PROFILE: '' }).profile).toBeUndefined();
  });

  it('REQ-122: a demo key shorter than 32 characters is refused', () => {
    expect(() => loadPrismConfig({ ...BASE, PRISM_DEMO_KEY: 'short' })).toThrow(ConfigError);
    // Compose's ${'$'}{PRISM_DEMO_KEY:-} arrives as an empty string: no key, not an error.
    expect(loadPrismConfig({ ...BASE, PRISM_DEMO_KEY: '' }).demoKey).toBeUndefined();
    const c = loadPrismConfig({ ...BASE, PRISM_DEMO_KEY: 'k'.repeat(32) });
    expect(c.demoKey).toEqual({
      key: 'k'.repeat(32),
      rpmLimit: 60,
      monthlyBudgetMicros: 5_000_000n,
    });
  });

  it('REQ-127: names the bad variables, never their values', () => {
    try {
      loadPrismConfig({ PRISM_DATABASE_URL: 'mysql://secret@x/y', PRISM_PORT: '0' });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      if (!(err instanceof ConfigError)) return;
      expect([...err.variables].sort()).toEqual(['PRISM_DATABASE_URL', 'PRISM_PORT']);
      expect(err.message).not.toContain('secret');
    }
  });

  it('REQ-127: every prism-lite variable has a line in .env.example', () => {
    const example = readFileSync(new URL('../../../../.env.example', import.meta.url), 'utf8');
    const keys = new Set([...example.matchAll(/^#? ?([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]));
    const missing = Object.keys(PRISM_ENV_SCHEMA.shape).filter((k) => !keys.has(k));
    expect(missing).toEqual([]);
  });

  it('REQ-127: provider URLs must end in /v1 and the drain must fit the stop grace period', () => {
    for (const bad of [
      { PRISM_ALPHA_URL: 'http://localhost:9001' },
      { PRISM_BETA_URL: 'http://localhost:9002/v1/chat' },
      { PRISM_DRAIN_MS: '10000' },
    ]) {
      expect(() => loadPrismConfig({ ...BASE, ...bad })).toThrow(ConfigError);
    }
  });

  it('REQ-280: the cache TTL is off by default and capped at 30 days', () => {
    expect(loadPrismConfig({ ...BASE, PRISM_CACHE_TTL_SECONDS: '600' }).gateway.cacheTtlMs).toBe(
      600_000,
    );
    for (const bad of ['-1', '2592001', 'soon']) {
      expect(() => loadPrismConfig({ ...BASE, PRISM_CACHE_TTL_SECONDS: bad }), bad).toThrow(
        ConfigError,
      );
    }
  });

  it('REQ-570: answer replay is off by default and takes only true or false', () => {
    expect(loadPrismConfig(BASE).gateway.answerReplay).toBe(false);
    expect(loadPrismConfig({ ...BASE, PRISM_ANSWER_REPLAY: 'true' }).gateway.answerReplay).toBe(
      true,
    );
    expect(() => loadPrismConfig({ ...BASE, PRISM_ANSWER_REPLAY: 'yes' })).toThrow(ConfigError);
  });

  it('REQ-523: stream limits take env values within their bounds', () => {
    const c = loadPrismConfig({
      ...BASE,
      PRISM_STREAM_IDLE_MS: '500',
      PRISM_STREAM_MAX_MS: '9000',
    });
    expect([c.gateway.streamIdleMs, c.gateway.streamMaxMs]).toEqual([500, 9_000]);
    for (const bad of [{ PRISM_STREAM_IDLE_MS: '0' }, { PRISM_STREAM_MAX_MS: '3600001' }]) {
      expect(() => loadPrismConfig({ ...BASE, ...bad })).toThrow(ConfigError);
    }
  });

  it('REQ-523: the hold grace must exceed twice the stream idle limit, and the defaults do', () => {
    const d = loadPrismConfig(BASE).gateway;
    expect(2 * d.streamIdleMs).toBeLessThan(d.holdGraceMs);
    const bad = { ...BASE, PRISM_STREAM_IDLE_MS: '20000', PRISM_HOLD_GRACE_MS: '40000' };
    expect(() => loadPrismConfig(bad)).toThrow(ConfigError);
    expect(() => loadPrismConfig(bad)).toThrow(/PRISM_STREAM_IDLE_MS/);
    expect(loadPrismConfig({ ...bad, PRISM_HOLD_GRACE_MS: '40001' }).gateway.holdGraceMs).toBe(
      40_001,
    );
  });

  it('REQ-522: showcase retry backoff defaults to 200 ms base and 2 s cap, with the cap at least the base', () => {
    expect(loadPrismConfig(BASE).gateway).toMatchObject({ retryBaseMs: 200, retryCapMs: 2_000 });
    expect(
      loadPrismConfig({ ...BASE, PRISM_RETRY_BASE_MS: '50', PRISM_RETRY_CAP_MS: '400' }).gateway,
    ).toMatchObject({ retryBaseMs: 50, retryCapMs: 400 });
    for (const bad of [
      { PRISM_RETRY_BASE_MS: '0' },
      { PRISM_RETRY_CAP_MS: '60001' },
      { PRISM_RETRY_BASE_MS: '500', PRISM_RETRY_CAP_MS: '400' },
    ]) {
      expect(() => loadPrismConfig({ ...BASE, ...bad }), JSON.stringify(bad)).toThrow(ConfigError);
    }
  });

  it('REQ-419: the admin token is unset by default and at least 32 characters when set', () => {
    expect(loadPrismConfig(BASE).adminToken).toBeUndefined();
    // Compose passes an unset variable as '': no admin route, not an error.
    expect(loadPrismConfig({ ...BASE, PRISM_ADMIN_TOKEN: '' }).adminToken).toBeUndefined();
    expect(() => loadPrismConfig({ ...BASE, PRISM_ADMIN_TOKEN: 'short' })).toThrow(ConfigError);
    expect(loadPrismConfig({ ...BASE, PRISM_ADMIN_TOKEN: 'a'.repeat(32) }).adminToken).toBe(
      'a'.repeat(32),
    );
  });

  it('REQ-531: the ops console needs the admin token and is never served under production', () => {
    const token = { PRISM_ADMIN_TOKEN: 'a'.repeat(32) };
    expect(loadPrismConfig(BASE).opsConsole).toBe(false);
    expect(loadPrismConfig({ ...BASE, PRISM_ADMIN_TOKEN: '' }).opsConsole).toBe(false);
    expect(loadPrismConfig({ ...BASE, ...token }).opsConsole).toBe(true);
    const production = loadPrismConfig({ ...BASE, ...token, RELAY_PROFILE: 'production' });
    expect(production.adminToken).toBe('a'.repeat(32));
    expect(production.opsConsole).toBe(false);
  });
  it('REQ-416: run key limits default and refuse values out of range', () => {
    const conn = BASE;
    expect(PRISM_ENV_SCHEMA.parse({ ...conn }).PRISM_RUN_KEY_RPM).toBe(600);
    expect(PRISM_ENV_SCHEMA.parse({ ...conn }).PRISM_RUN_KEY_BUDGET_MICROS).toBe(100_000_000);
    for (const bad of [
      { PRISM_RUN_KEY_RPM: '0' },
      { PRISM_RUN_KEY_RPM: '100001' },
      { PRISM_RUN_KEY_BUDGET_MICROS: '-1' },
      { PRISM_RUN_KEY_BUDGET_MICROS: '1000000000001' },
    ]) {
      expect(PRISM_ENV_SCHEMA.safeParse({ ...conn, ...bad }).success).toBe(false);
    }
  });
});

describe('REQ-525: embedder config', () => {
  const VOCAB = 'a'.repeat(64);
  const variables = (env: Record<string, string>) => {
    try {
      loadPrismConfig({ ...BASE, ...env });
    } catch (err) {
      if (err instanceof ConfigError) return err.variables;
      throw err;
    }
    return [];
  };

  it('REQ-525: is off unless asked for', () => {
    expect(loadPrismConfig(BASE).embedder).toBeUndefined();
  });

  it('REQ-525: defaults to the pinned MiniLM file in the image and needs the vocab hash', () => {
    expect(variables({ PRISM_EMBEDDER: 'onnx' })).toEqual(['PRISM_EMBED_VOCAB_SHA256']);
    expect(
      loadPrismConfig({ ...BASE, PRISM_EMBEDDER: 'onnx', PRISM_EMBED_VOCAB_SHA256: VOCAB })
        .embedder,
    ).toEqual({
      name: 'minilm-l6-v2',
      modelPath: '/relay/models/minilm-1/model.onnx',
      modelSha256: MINILM_MODEL_SHA256,
      vocabPath: '/relay/models/minilm-1/vocab.txt',
      vocabSha256: VOCAB,
      maxTokens: 256,
    });
  });

  it('REQ-525: refuses a hash that is not lowercase hex sha256 and a token limit out of range', () => {
    const on = { PRISM_EMBEDDER: 'onnx', PRISM_EMBED_VOCAB_SHA256: VOCAB };
    expect(variables({ ...on, PRISM_EMBED_MODEL_SHA256: 'A'.repeat(64) })).toEqual([
      'PRISM_EMBED_MODEL_SHA256',
    ]);
    expect(variables({ ...on, PRISM_EMBED_VOCAB_SHA256: 'abc' })).toEqual([
      'PRISM_EMBED_VOCAB_SHA256',
    ]);
    expect(variables({ ...on, PRISM_EMBED_MAX_TOKENS: '513' })).toEqual(['PRISM_EMBED_MAX_TOKENS']);
    expect(variables({ PRISM_EMBEDDER: 'transformers' })).toEqual(['PRISM_EMBEDDER']);
  });
});

describe('REQ-524: semantic cache config', () => {
  const ON = {
    PRISM_EMBEDDER: 'onnx',
    PRISM_EMBED_VOCAB_SHA256: 'a'.repeat(64),
    PRISM_CACHE_TTL_SECONDS: '3600',
  };
  const variables = (env: Record<string, string>) => {
    try {
      loadPrismConfig({ ...BASE, ...env });
    } catch (err) {
      if (err instanceof ConfigError) return err.variables;
      throw err;
    }
    return [];
  };

  it('REQ-524: is off without a threshold, an empty one included', () => {
    expect(loadPrismConfig({ ...BASE, ...ON }).semanticCache).toBeUndefined();
    expect(
      loadPrismConfig({ ...BASE, ...ON, PRISM_SEMANTIC_CACHE_THRESHOLD: '' }).semanticCache,
    ).toBeUndefined();
  });

  it('REQ-524: takes a threshold above 0 and at most 1, with 200 candidates by default', () => {
    expect(
      loadPrismConfig({ ...BASE, ...ON, PRISM_SEMANTIC_CACHE_THRESHOLD: '0.87' }).semanticCache,
    ).toEqual({ threshold: 0.87, candidates: 200 });
    for (const bad of ['0', '1.01', '-0.5', 'high']) {
      expect(variables({ ...ON, PRISM_SEMANTIC_CACHE_THRESHOLD: bad })).toEqual([
        'PRISM_SEMANTIC_CACHE_THRESHOLD',
      ]);
    }
    expect(
      variables({
        ...ON,
        PRISM_SEMANTIC_CACHE_THRESHOLD: '0.9',
        PRISM_SEMANTIC_CACHE_CANDIDATES: '0',
      }),
    ).toEqual(['PRISM_SEMANTIC_CACHE_CANDIDATES']);
  });

  it('REQ-524: refuses a threshold without the embedder or without a cache TTL', () => {
    expect(
      variables({ PRISM_CACHE_TTL_SECONDS: '3600', PRISM_SEMANTIC_CACHE_THRESHOLD: '0.9' }),
    ).toEqual(['PRISM_SEMANTIC_CACHE_THRESHOLD']);
    expect(
      variables({ ...ON, PRISM_CACHE_TTL_SECONDS: '0', PRISM_SEMANTIC_CACHE_THRESHOLD: '0.9' }),
    ).toEqual(['PRISM_SEMANTIC_CACHE_THRESHOLD']);
  });
});
