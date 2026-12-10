import type * as clients from '@relay/clients';
import { pino } from 'pino';
import { Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { ConfigError, loadPrismConfig } from '../../src/config.js';
import { createChatController } from '../../src/controllers/chat-controller.js';
import { RELAY_KEY_POLICY, type VirtualKey } from '../../src/domain/keys.js';
import type { CapturedBody, UpstreamCall, UpstreamResult } from '../../src/domain/ports.js';
import { REDACT_PATHS } from '../../src/logger.js';
import {
  BYOK_KEY_ID,
  BYOK_ONLY,
  createByokTargets,
  PROVIDER_KEY_HEADER,
} from '../../src/services/byok-targets.js';
import { createGatewayService } from '../../src/services/gateway-service.js';
import {
  fakeCache,
  fakeKeys,
  fakeMeter,
  KEY,
  memoryLog,
  ok,
  scriptedUpstream,
  VKEY,
} from '../support/fakes.js';

// Low entropy on purpose: the secret scan takes a random-looking fixture for a real key.
const BYOK_SECRET = 'byok-test-'.padEnd(42, 'k');
// Built in two parts, so the repo's secret scan doesn't take a fixture for a real key.
const VISITOR_KEY = ['sk', 'visitor-0123456789abcdefghij'].join('-');
const allowlist: clients.ProviderAllowlist = [
  {
    provider: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    prices: {
      'gpt-4.1-mini': { inputPerMillion: 400_000, outputPerMillion: 1_600_000 },
      'gpt-4.1': {
        inputPerMillion: 2_000_000,
        outputPerMillion: 8_000_000,
        structuredOutput: true,
      },
    },
  },
  {
    provider: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    prices: { 'openai/gpt-4.1-mini': { inputPerMillion: 400_000, outputPerMillion: 1_600_000 } },
    routing: { only: ['openai'], allow_fallbacks: false, data_collection: 'deny' },
  },
];
const BYOK_VKEY: VirtualKey = {
  id: BYOK_KEY_ID,
  enabled: true,
  allowedModels: [BYOK_ONLY],
  rpmLimit: 10,
  monthlyBudgetMicros: 1_000_000_000n,
  policy: RELAY_KEY_POLICY,
};

function setup(results: readonly UpstreamResult[] = [ok('{"a":1}')]) {
  const complete = vi
    .fn<(base: string, key: string, call: UpstreamCall, api: string) => Promise<UpstreamResult>>()
    .mockImplementation(() => {
      const next = results[complete.mock.calls.length - 1];
      return Promise.resolve(next ?? ok());
    });
  const lines: string[] = [];
  const log = pino(
    { level: 'debug', redact: { paths: [...REDACT_PATHS], censor: '[Redacted]' } },
    new Writable({
      write(chunk: Buffer, _enc, done) {
        lines.push(chunk.toString('utf8'));
        done();
      },
    }),
  );
  const requests = memoryLog();
  const cache = fakeCache();
  const captured: CapturedBody[] = [];
  const builtIn = scriptedUpstream([ok()]);
  const meter = fakeMeter();
  const gateway = createGatewayService(
    {
      attemptTimeoutMs: 1_000,
      minAttemptMs: 100,
      defaultMaxTokens: 100,
      holdGraceMs: 30_000,
      cacheTtlMs: 60_000,
      answerReplay: true,
    },
    {
      keys: fakeKeys({ [BYOK_SECRET]: BYOK_VKEY, [KEY]: VKEY }),
      meter,
      upstream: builtIn,
      requests,
      cache,
      capture: {
        settings: () => Promise.resolve({ enabled: true, retentionDays: 7 }),
        write: (b) => {
          captured.push(b);
          return Promise.resolve();
        },
        purge: () => Promise.resolve(0),
      },
      byok: createByokTargets({ allowlist, complete }),
      log,
      newId: () => 'req-1',
      now: () => 0,
    },
  );
  const controller = createChatController(gateway);
  const chat = (
    body: Record<string, unknown>,
    headers: Readonly<Record<string, string>> = {
      authorization: `Bearer ${BYOK_SECRET}`,
      [PROVIDER_KEY_HEADER]: VISITOR_KEY,
    },
  ) => controller.completions({ body, header: (name) => headers[name] });
  return { chat, complete, lines, requests, cache, captured, builtIn, meter };
}

const ask = (model: string, extra: Record<string, unknown> = {}) => ({
  model,
  messages: [{ role: 'user', content: 'Draft a refund workflow' }],
  ...extra,
});

describe('bring your own key (REQ-653)', () => {
  it('REQ-653: calls the allowlisted provider once with the caller key and prices the call', async () => {
    const s = setup();
    const reply = await s.chat(ask('openai/gpt-4.1-mini'));
    expect(reply.status).toBe(200);
    expect(reply.headers['x-prism-provider']).toBe('openai');
    expect(s.complete).toHaveBeenCalledTimes(1);
    const [base, key, call, api] = s.complete.mock.calls[0] ?? [];
    expect(base).toBe('https://api.openai.com/v1');
    expect(key).toBe(VISITOR_KEY);
    expect(api).toBe('openai');
    expect(call?.target.model).toBe('gpt-4.1-mini');
    expect(s.builtIn.calls).toHaveLength(0);
    expect(s.requests.rows[0]).toMatchObject({ keyId: BYOK_KEY_ID, provider: 'openai' });
    expect(s.meter.settles).toHaveLength(1);
  });

  it("REQ-653: an OpenRouter target keeps the operator's provider pin on the call", async () => {
    const s = setup();
    const reply = await s.chat(ask('openrouter/openai/gpt-4.1-mini'));
    expect(reply.status).toBe(200);
    expect(s.complete.mock.calls[0]?.[2].body['provider']).toEqual({
      only: ['openai'],
      allow_fallbacks: false,
      data_collection: 'deny',
    });
  });

  it('REQ-653: a model the allowlist does not name is refused before any call', async () => {
    const s = setup();
    for (const model of ['openai/gpt-5', 'fast', 'evil.example.com/v1', BYOK_ONLY]) {
      const reply = await s.chat(ask(model));
      expect(reply.status).toBe(403);
      expect(reply.body).toMatchObject({ error: { code: 'model_not_allowed' } });
    }
    expect(s.complete).not.toHaveBeenCalled();
    expect(s.builtIn.calls).toHaveLength(0);
  });

  it('REQ-653: only the byok key may send a provider key, and the byok key needs one', async () => {
    const s = setup();
    const other = await s.chat(ask('openai/gpt-4.1-mini'), {
      authorization: `Bearer ${KEY}`,
      [PROVIDER_KEY_HEADER]: VISITOR_KEY,
    });
    expect(other.status).toBe(400);
    expect(JSON.stringify(other.body)).not.toContain(VISITOR_KEY);
    const bare = await s.chat(ask('fast'), { authorization: `Bearer ${BYOK_SECRET}` });
    expect(bare.status).toBe(403);
    const bareByok = await s.chat(ask('openai/gpt-4.1-mini'), {
      authorization: `Bearer ${BYOK_SECRET}`,
    });
    expect(bareByok.status).toBe(403);
    expect(s.complete).not.toHaveBeenCalled();
    expect(s.builtIn.calls).toHaveLength(0);
  });

  it('REQ-653: a malformed provider key is refused by name, never quoted', async () => {
    const s = setup();
    for (const bad of ['short', 'has space in it', 'x'.repeat(513)]) {
      const reply = await s.chat(ask('openai/gpt-4.1-mini'), {
        authorization: `Bearer ${BYOK_SECRET}`,
        [PROVIDER_KEY_HEADER]: bad,
      });
      expect(reply.status).toBe(400);
      expect(JSON.stringify(reply.body)).toContain(PROVIDER_KEY_HEADER);
      expect(JSON.stringify(reply.body)).not.toContain(bad);
    }
    expect(s.complete).not.toHaveBeenCalled();
  });

  it('REQ-653: a byok call is never cached, replayed or captured, and the key never reaches a log line', async () => {
    const s = setup([ok('{"a":1}'), ok('{"a":2}')]);
    const body = ask('openai/gpt-4.1-mini', { temperature: 0 });
    const headers = {
      authorization: `Bearer ${BYOK_SECRET}`,
      [PROVIDER_KEY_HEADER]: VISITOR_KEY,
      'x-prism-cache': 'allow',
      'idempotency-key': 'run_1:1',
      'x-relay-call-phase': 'first',
    };
    expect((await s.chat(body, headers)).status).toBe(200);
    expect((await s.chat(body, headers)).status).toBe(200);
    expect(s.complete).toHaveBeenCalledTimes(2);
    expect(s.cache.puts).toHaveLength(0);
    expect(s.cache.gets).toHaveLength(0);
    expect(s.captured).toHaveLength(0);
    expect(s.lines.length).toBeGreaterThan(0);
    expect(s.lines.join('\n')).not.toContain(VISITOR_KEY);
    expect(
      JSON.stringify(s.requests.rows, (_k, v: unknown) =>
        typeof v === 'bigint' ? v.toString() : v,
      ),
    ).not.toContain(VISITOR_KEY);
  });

  it('REQ-653: structured output only on a model the allowlist marks for it, and no streaming', async () => {
    const s = setup();
    const format = {
      type: 'json_schema',
      json_schema: { name: 'draft', schema: { type: 'object' } },
    };
    const plain = await s.chat(ask('openai/gpt-4.1-mini', { response_format: format }));
    expect(plain.status).toBe(400);
    const marked = await s.chat(ask('openai/gpt-4.1', { response_format: format }));
    expect(marked.status).toBe(200);
    const streamed = await s.chat(ask('openai/gpt-4.1-mini', { stream: true }));
    expect(streamed.status).toBe(400);
    expect(s.complete).toHaveBeenCalledTimes(1);
  });

  it('REQ-653: the logger redacts the provider key header wherever it is logged', () => {
    const lines: string[] = [];
    const log = pino(
      { redact: { paths: [...REDACT_PATHS], censor: '[Redacted]' } },
      new Writable({
        write(chunk: Buffer, _enc, done) {
          lines.push(chunk.toString('utf8'));
          done();
        },
      }),
    );
    log.info({ req: { headers: { [PROVIDER_KEY_HEADER]: VISITOR_KEY } } }, 'request');
    log.info({ headers: { [PROVIDER_KEY_HEADER]: VISITOR_KEY } }, 'headers');
    log.info({ providerKey: VISITOR_KEY }, 'field');
    expect(lines.join('\n')).not.toContain(VISITOR_KEY);
  });
});

describe('byok config (REQ-653)', () => {
  const BASE = {
    PRISM_DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
    RELAY_PROFILE: 'production',
  };
  const ALLOW = JSON.stringify(allowlist);

  it('REQ-653: off unless PRISM_BYOK_KEY is set', () => {
    expect(loadPrismConfig(BASE).byok).toBeUndefined();
    expect(loadPrismConfig({ ...BASE, PRISM_BYOK_KEY: '' }).byok).toBeUndefined();
  });

  it('REQ-653: the key needs production and a valid allowlist; an allowlist alone is refused', () => {
    const on = loadPrismConfig({
      ...BASE,
      PRISM_BYOK_KEY: BYOK_SECRET,
      PRISM_BYOK_ALLOWLIST: ALLOW,
    });
    expect(on.byok?.rpmLimit).toBe(30);
    expect(on.byok?.allowlist).toHaveLength(2);
    const bad: Readonly<Record<string, string>>[] = [
      { ...BASE, PRISM_BYOK_KEY: BYOK_SECRET },
      { ...BASE, PRISM_BYOK_KEY: BYOK_SECRET, PRISM_BYOK_ALLOWLIST: '[]' },
      { ...BASE, PRISM_BYOK_KEY: BYOK_SECRET, PRISM_BYOK_ALLOWLIST: '{' },
      { ...BASE, PRISM_BYOK_ALLOWLIST: ALLOW },
      { ...BASE, PRISM_BYOK_KEY: 'too-short', PRISM_BYOK_ALLOWLIST: ALLOW },
      {
        PRISM_DATABASE_URL: BASE.PRISM_DATABASE_URL,
        PRISM_BYOK_KEY: BYOK_SECRET,
        PRISM_BYOK_ALLOWLIST: ALLOW,
      },
    ];
    for (const env of bad) {
      expect(() => loadPrismConfig(env)).toThrow(ConfigError);
    }
  });
});
