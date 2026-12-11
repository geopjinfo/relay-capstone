import { hostname } from 'node:os';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  loadWorkerConfig,
  MIGRATE_ENV_SCHEMA,
  loadMigrateConfig,
  loadShowcaseConfig,
  WORKER_ENV_SCHEMA,
} from '../../src/config.js';

const BASE = {
  DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
  AI_MODEL: 'alpha-small',
  AI_API_KEY: 'mock-key',
};

// A multi-mode production worker with the mail sender multi mode needs (REQ-701).
const MULTI = {
  ...BASE,
  RELAY_PROFILE: 'production',
  RELAY_TENANCY: 'multi',
  RELAY_EMAIL_TRANSPORT: 'smtp',
  RELAY_SMTP_URL: 'smtps://relay@mail.example.com',
  RELAY_EMAIL_FROM: 'Relay <relay@example.com>',
};

function errorFor(env: Record<string, string>): ConfigError {
  try {
    loadWorkerConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return err;
    throw err;
  }
  throw new Error('config loaded');
}

describe('worker config', () => {
  it('REQ-701: tenancy is single by default; multi needs production, the SSRF guard, a mail sender', () => {
    expect(loadWorkerConfig(BASE).tenancy).toBe('single');
    // Graded refuses multi itself, so the multi-only checks never run there.
    expect(errorFor({ ...BASE, RELAY_TENANCY: 'multi' }).variables).toEqual(['RELAY_TENANCY']);
    const prod = { ...BASE, RELAY_PROFILE: 'production', RELAY_TENANCY: 'multi' };
    const err = errorFor({ ...prod, RELAY_SSRF_GUARD: 'false' });
    expect(err.variables).toEqual(['RELAY_SSRF_GUARD', 'RELAY_EMAIL_TRANSPORT']);
    expect(err.message).toContain('RELAY_SSRF_GUARD: must be on with RELAY_TENANCY=multi');
    expect(err.message).toContain(
      'RELAY_EMAIL_TRANSPORT: must name a sender with RELAY_TENANCY=multi',
    );
    const smtp = {
      RELAY_EMAIL_TRANSPORT: 'smtp',
      RELAY_SMTP_URL: 'smtps://relay@mail.example.com',
      RELAY_EMAIL_FROM: 'Relay <relay@example.com>',
    };
    expect(loadWorkerConfig({ ...prod, ...smtp }).tenancy).toBe('multi');
  });

  it('REQ-745: fair-share metrics are multi only, naming 10 orgs by default, at most 50, 0 for none', () => {
    expect(loadWorkerConfig(BASE).fairShareMetrics).toBeNull();
    expect(errorFor({ ...BASE, RELAY_ORG_DUE_TOP_N: '5' }).variables).toEqual([
      'RELAY_ORG_DUE_TOP_N',
    ]);
    expect(errorFor({ ...BASE, RELAY_ORG_DUE_TOP_N: '5' }).message).toContain(
      'RELAY_ORG_DUE_TOP_N: needs RELAY_TENANCY=multi',
    );
    const multi = {
      ...BASE,
      RELAY_PROFILE: 'production',
      RELAY_TENANCY: 'multi',
      RELAY_EMAIL_TRANSPORT: 'smtp',
      RELAY_SMTP_URL: 'smtps://relay@mail.example.com',
      RELAY_EMAIL_FROM: 'Relay <relay@example.com>',
    };
    expect(loadWorkerConfig(multi).fairShareMetrics).toEqual({ orgDueTopN: 10 });
    expect(loadWorkerConfig({ ...multi, RELAY_ORG_DUE_TOP_N: '0' }).fairShareMetrics).toEqual({
      orgDueTopN: 0,
    });
    expect(errorFor({ ...multi, RELAY_ORG_DUE_TOP_N: '51' }).variables).toEqual([
      'RELAY_ORG_DUE_TOP_N',
    ]);
  });

  it('REQ-070: fills the SAD section 13 defaults, with the D-025 lease numbers', () => {
    const c = loadWorkerConfig({ ...BASE, WORKER_ID: 'w1' });
    expect(c.lease).toEqual({
      owner: 'w1',
      leaseMs: 20_000,
      heartbeatMs: 5_000,
      beatTimeoutMs: 5_000,
      maxReclaims: 10,
    });
    expect(c.runner).toEqual({
      pollMs: 500,
      concurrency: 1,
      drainMs: 30_000,
      auditSealMs: 10_000,
      wakeJitterMs: 0,
      claimBatch: 1,
    });
    expect(c.database).toMatchObject({
      max: 10,
      applicationName: 'relay-worker:w1',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    });
    expect(c.database).not.toHaveProperty('lockTimeoutMs');
    expect(c.engine).toEqual({
      maxStepsCeiling: 1_000,
      maxAttempts: 6,
      retryBaseMs: 2_000,
      retryCapMs: 30_000,
    });
    expect(c.lease.maxReclaims).toBe(10);
    expect(Object.isFrozen(c)).toBe(true);
  });

  it('REQ-575: production takes over in about 10 s while graded keeps the D-025 20 s lease', () => {
    const lease = (env: Record<string, string>) => loadWorkerConfig({ ...BASE, ...env }).lease;
    expect(lease({ RELAY_PROFILE: 'graded' })).toMatchObject({
      leaseMs: 20_000,
      heartbeatMs: 5_000,
    });
    expect(lease({ RELAY_PROFILE: 'production' })).toMatchObject({
      leaseMs: 10_000,
      heartbeatMs: 2_500,
    });
    // Either number overrides; a heartbeat left unset follows the lease it's given.
    expect(lease({ RELAY_PROFILE: 'production', WORKER_LEASE_MS: '6000' })).toMatchObject({
      leaseMs: 6_000,
      heartbeatMs: 1_500,
    });
    expect(lease({ RELAY_PROFILE: 'graded', WORKER_HEARTBEAT_MS: '2000' })).toMatchObject({
      leaseMs: 20_000,
      heartbeatMs: 2_000,
    });
    // A beat waits at most one interval, and never longer than the pool's statement timeout.
    expect(lease({ RELAY_PROFILE: 'production' }).beatTimeoutMs).toBe(2_500);
    expect(lease({ RELAY_PROFILE: 'production', WORKER_LEASE_MS: '60000' }).beatTimeoutMs).toBe(
      5_000,
    );
    // The check runs on the numbers in force, defaults included.
    expect(
      errorFor({ ...BASE, RELAY_PROFILE: 'production', WORKER_HEARTBEAT_MS: '5000' }).variables,
    ).toEqual(['WORKER_HEARTBEAT_MS']);
  });

  it('REQ-645: accepts bounded jitter and a batch up to worker concurrency', () => {
    expect(
      loadWorkerConfig({
        ...BASE,
        WORKER_CONCURRENCY: '4',
        RELAY_WAKE_JITTER_MS: '50',
        RELAY_CLAIM_BATCH: '4',
      }).runner,
    ).toMatchObject({ wakeJitterMs: 50, claimBatch: 4 });
    for (const jitter of ['-1', '51', '1.5']) {
      expect(errorFor({ ...BASE, RELAY_WAKE_JITTER_MS: jitter }).variables).toEqual([
        'RELAY_WAKE_JITTER_MS',
      ]);
    }
    for (const batch of ['0', '5', '1.5']) {
      expect(
        errorFor({ ...BASE, WORKER_CONCURRENCY: '4', RELAY_CLAIM_BATCH: batch }).variables,
      ).toEqual(['RELAY_CLAIM_BATCH']);
    }
  });

  it('REQ-070: WORKER_METRICS_PORT defaults to 9464, and 0 asks for a free port', () => {
    expect(loadWorkerConfig(BASE).metrics).toEqual({ host: '127.0.0.1', port: 9_464 });
    expect(loadWorkerConfig({ ...BASE, WORKER_METRICS_PORT: '0' }).metrics.port).toBe(0);
    expect(errorFor({ ...BASE, WORKER_METRICS_PORT: '65536' }).variables).toEqual([
      'WORKER_METRICS_PORT',
    ]);
  });

  it('REQ-070: without WORKER_ID the id is hostname:pid:random', () => {
    const c = loadWorkerConfig(BASE);
    expect(c.workerId).toMatch(new RegExp(`^.+:${String(process.pid)}:[0-9a-f]{6}$`));
  });

  it('REQ-070: a missing or invalid variable fails naming the variable', () => {
    expect(errorFor({ AI_MODEL: 'm', AI_API_KEY: 'k' }).variables).toEqual(['DATABASE_URL']);
    expect(errorFor({ ...BASE, DATABASE_URL: 'mysql://x/y' }).variables).toEqual(['DATABASE_URL']);
    expect(errorFor({ ...BASE, WORKER_LEASE_MS: 'soon' }).message).toContain('WORKER_LEASE_MS');
    expect(
      errorFor({ ...BASE, WORKER_LEASE_MS: '10000', WORKER_HEARTBEAT_MS: '5000' }).variables,
    ).toEqual(['WORKER_HEARTBEAT_MS']);
    expect(
      errorFor({ ...BASE, WORKER_CONCURRENCY: '4', DATABASE_POOL_MAX: '4' }).variables,
    ).toEqual(['DATABASE_POOL_MAX']);
    expect(errorFor({ ...BASE, ENGINE_MAX_STEPS_CEILING: '50' }).variables).toEqual([
      'ENGINE_MAX_STEPS_CEILING',
    ]);
  });

  it('REQ-079: with AI_PROVIDER=direct a -latest model alias is refused', () => {
    const err = errorFor({ ...BASE, AI_PROVIDER: 'direct', AI_MODEL: 'gpt-x-latest' });
    expect(err.variables).toEqual(['AI_MODEL']);
    expect(
      loadWorkerConfig({ ...BASE, AI_PROVIDER: 'direct', AI_MODEL: 'model-2026-01-01' }).ai.model,
    ).toBe('model-2026-01-01');
  });

  it('REQ-288: OpenRouter routing, reasoning effort and seed parse, and only with AI_PROVIDER=direct', () => {
    const direct = {
      ...BASE,
      AI_PROVIDER: 'direct',
      AI_BASE_URL: 'https://openrouter.ai/api/v1',
      AI_MODEL: 'openai/gpt-6-luna',
    };
    expect(loadWorkerConfig(direct).ai).toMatchObject({
      routing: null,
      reasoningEffort: null,
      seed: null,
    });
    const on = loadWorkerConfig({
      ...direct,
      AI_PROVIDER_ROUTING:
        '{"only":["openai"],"allow_fallbacks":false,"require_parameters":true,"data_collection":"deny","zdr":true}',
      AI_REASONING_EFFORT: 'none',
      AI_SEED: '7',
    });
    expect(on.ai).toMatchObject({
      routing: {
        only: ['openai'],
        allow_fallbacks: false,
        require_parameters: true,
        data_collection: 'deny',
        zdr: true,
      },
      reasoningEffort: 'none',
      seed: 7,
    });
    // A typo or a value outside OpenRouter's shape fails at start, naming the variable.
    for (const bad of ['not json', '[]', '{"allow_fallback":false}', '{"data_collection":"maybe"}'])
      expect(errorFor({ ...direct, AI_PROVIDER_ROUTING: bad }).variables, bad).toEqual([
        'AI_PROVIDER_ROUTING',
      ]);
    expect(errorFor({ ...direct, AI_REASONING_EFFORT: 'turbo' }).variables).toEqual([
      'AI_REASONING_EFFORT',
    ]);
    // A misspelt key is named, never a value.
    expect(
      errorFor({ ...direct, AI_PROVIDER_ROUTING: '{"allow_fallback":false}' }).message,
    ).toContain('unknown allow_fallback');
    // Prism-lite answers 400 to these fields and the mock ignores them.
    const routingJson = '{"only":["openai"]}';
    for (const provider of ['prism', 'mock'])
      expect(
        errorFor({
          ...BASE,
          AI_PROVIDER: provider,
          AI_PROVIDER_ROUTING: routingJson,
          AI_REASONING_EFFORT: 'none',
          AI_SEED: '1',
        }).variables,
        provider,
      ).toEqual(['AI_PROVIDER_ROUTING', 'AI_REASONING_EFFORT', 'AI_SEED']);
    // `provider` is OpenRouter's field: OpenAI itself would 400 every call.
    expect(
      errorFor({
        ...direct,
        AI_BASE_URL: 'https://api.openai.com/v1',
        AI_PROVIDER_ROUTING: routingJson,
      }).variables,
    ).toEqual(['AI_PROVIDER_ROUTING']);
    // A base URL without a scheme is reported against AI_BASE_URL, not thrown.
    expect(
      errorFor({ ...direct, AI_BASE_URL: 'openrouter.ai/api/v1', AI_PROVIDER_ROUTING: routingJson })
        .variables,
    ).toEqual(['AI_BASE_URL']);
    // A blank line in .env means unset, under any provider.
    const blank = { AI_PROVIDER_ROUTING: ' ', AI_REASONING_EFFORT: '', AI_SEED: '' };
    expect(loadWorkerConfig({ ...BASE, ...blank }).ai).toMatchObject({
      routing: null,
      reasoningEffort: null,
      seed: null,
    });
    expect(loadWorkerConfig({ ...direct, ...blank }).ai.seed).toBeNull();
  });

  it('REQ-288: with AI_PROVIDER=direct, OpenRouter auto-routing and floating variants are refused', () => {
    for (const model of [
      'openrouter/auto',
      '~openai/gpt-mini-latest',
      'openai/gpt-6-luna:free',
      'openai/gpt-6-luna:nitro',
      'openai/gpt-6-luna:floor',
    ])
      expect(
        errorFor({ ...BASE, AI_PROVIDER: 'direct', AI_MODEL: model }).variables,
        model,
      ).toEqual(['AI_MODEL']);
    // The mock and Prism-lite aliases are not checked.
    expect(loadWorkerConfig({ ...BASE, AI_MODEL: 'openrouter/auto' }).ai.model).toBe(
      'openrouter/auto',
    );
  });

  it('REQ-288: the OpenRouter checks ignore case in the model and a trailing dot in the host', () => {
    const direct = {
      ...BASE,
      AI_PROVIDER: 'direct',
      AI_BASE_URL: 'https://OpenRouter.ai./api/v1',
      AI_MODEL: 'openai/gpt-6-luna',
      AI_PROVIDER_ROUTING: '{"only":["openai"]}',
    };
    expect(loadWorkerConfig(direct).ai.routing).toEqual({ only: ['openai'] });
    for (const model of ['OpenRouter/Auto', 'openai/gpt-6-luna:Free', 'openai/gpt-6-luna:NITRO']) {
      expect(errorFor({ ...direct, AI_MODEL: model }).variables, model).toEqual(['AI_MODEL']);
    }
  });

  it('REQ-070: every worker variable has a line in .env.example', () => {
    const example = readFileSync(new URL('../../../../.env.example', import.meta.url), 'utf8');
    const keys = new Set([...example.matchAll(/^#? ?([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]));
    const missing = Object.keys(WORKER_ENV_SCHEMA.shape).filter((k) => !keys.has(k));
    expect(missing).toEqual([]);
  });

  it('D-016: WORKER_LOOPBACK_TARGET is off by default and parses host:port when set', () => {
    expect(loadWorkerConfig(BASE).loopbackTarget).toBeNull();
    expect(
      loadWorkerConfig({ ...BASE, WORKER_LOOPBACK_TARGET: 'mock-world:9210' }).loopbackTarget,
    ).toEqual({ host: 'mock-world', port: 9210 });
    for (const bad of ['mock-world', 'mock-world:0', 'mock-world:70000', 'http://x:1', ':9210'])
      expect(errorFor({ ...BASE, WORKER_LOOPBACK_TARGET: bad }).variables, bad).toEqual([
        'WORKER_LOOPBACK_TARGET',
      ]);
  });

  it('REQ-067: the migrate step reads only DATABASE_URL', () => {
    // Under graded, the URL is all that changes what migrate does: it always seeds.
    const url = { DATABASE_URL: 'postgres://u:p@h:5432/d' };
    expect(loadMigrateConfig(url)).toEqual({
      databaseUrl: url.DATABASE_URL,
      seed: true,
      showcase: false,
    });
    expect(loadMigrateConfig({ ...url, RELAY_SEED_DEMO: 'false' }).seed).toBe(true);
    expect(MIGRATE_ENV_SCHEMA.safeParse({ DATABASE_URL: 'mysql://x/y' }).success).toBe(false);
  });

  it('REQ-276: the migrate step also reads the profile, NODE_ENV and RELAY_SEED_DEMO, nothing else', () => {
    expect(Object.keys(MIGRATE_ENV_SCHEMA.shape)).toEqual([
      'DATABASE_URL',
      'NODE_ENV',
      'RELAY_PROFILE',
      'RELAY_SEED_DEMO',
    ]);
    // The image sets NODE_ENV=production: without a profile, migrate refuses rather than seed.
    expect(() =>
      loadMigrateConfig({ DATABASE_URL: 'postgres://u:p@h/d', NODE_ENV: 'production' }),
    ).toThrow(/RELAY_PROFILE/);
    // What graded compose gives it: the image's NODE_ENV, graded, and an empty RELAY_SEED_DEMO.
    expect(
      loadMigrateConfig({
        DATABASE_URL: 'postgres://u:p@h/d',
        NODE_ENV: 'production',
        RELAY_PROFILE: 'graded',
        RELAY_SEED_DEMO: '',
      }).seed,
    ).toBe(true);
    expect(() =>
      loadMigrateConfig({ DATABASE_URL: 'postgres://u:p@h/d', NODE_ENV: 'Production' }),
    ).toThrow(/NODE_ENV/);
  });

  it('REQ-276: production publishes the demo seeds only with RELAY_SEED_DEMO=true; graded always does', () => {
    const url = { DATABASE_URL: 'postgres://u:p@h:5432/d' };
    expect(loadMigrateConfig(url).seed).toBe(true);
    expect(loadMigrateConfig({ ...url, RELAY_PROFILE: '', RELAY_SEED_DEMO: '' }).seed).toBe(true);
    expect(
      loadMigrateConfig({ ...url, RELAY_PROFILE: 'graded', RELAY_SEED_DEMO: 'false' }).seed,
    ).toBe(true);
    expect(loadMigrateConfig({ ...url, RELAY_PROFILE: 'production' }).seed).toBe(false);
    expect(
      loadMigrateConfig({ ...url, RELAY_PROFILE: 'production', RELAY_SEED_DEMO: '' }).seed,
    ).toBe(false);
    expect(
      loadMigrateConfig({ ...url, RELAY_PROFILE: 'production', RELAY_SEED_DEMO: 'true' }).seed,
    ).toBe(true);
    expect(() => loadMigrateConfig({ ...url, RELAY_SEED_DEMO: 'yes' })).toThrow(/RELAY_SEED_DEMO/);
  });

  it('REQ-585: the trial refund showcase is seeded only with RELAY_SEED_DEMO=true, under any profile', () => {
    const url = { DATABASE_URL: 'postgres://u:p@h:5432/d' };
    expect(loadMigrateConfig(url).showcase).toBe(false);
    expect(loadMigrateConfig({ ...url, RELAY_SEED_DEMO: '' }).showcase).toBe(false);
    expect(loadMigrateConfig({ ...url, RELAY_SEED_DEMO: 'false' }).showcase).toBe(false);
    expect(loadMigrateConfig({ ...url, RELAY_PROFILE: 'graded' }).showcase).toBe(false);
    expect(loadMigrateConfig({ ...url, RELAY_PROFILE: 'production' }).showcase).toBe(false);
    expect(
      loadMigrateConfig({ ...url, RELAY_PROFILE: 'production', RELAY_SEED_DEMO: 'true' }),
    ).toMatchObject({ seed: true, showcase: false });
  });

  it('REQ-486: where the showcase GitHub calls go is read apart from the migrate env, with the demo alias by default', () => {
    expect(loadShowcaseConfig({})).toEqual({ githubUrl: 'http://mock-github:9213' });
    expect(loadShowcaseConfig({ RELAY_DEMO_GITHUB_URL: '' })).toEqual({
      githubUrl: 'http://mock-github:9213',
    });
    expect(
      loadShowcaseConfig({ RELAY_DEMO_GITHUB_URL: 'http://relay-trial-chaos-x1y2:9213/' }),
    ).toEqual({ githubUrl: 'http://relay-trial-chaos-x1y2:9213' });
    for (const bad of [
      'ftp://h:1',
      'not a url',
      'http://h:9213/repos',
      'http://h:9213?x=1',
      'http://u:p@h:9213',
      'http://:p@h:9213',
    ])
      expect(() => loadShowcaseConfig({ RELAY_DEMO_GITHUB_URL: bad }), bad).toThrow(
        /RELAY_DEMO_GITHUB_URL/,
      );
    // Not one of the migrate step's own variables (REQ-276): graded and production never read it.
    expect(Object.keys(MIGRATE_ENV_SCHEMA.shape)).not.toContain('RELAY_DEMO_GITHUB_URL');
  });

  it('REQ-509: the showcases need RELAY_SEED_DEMO=showcase, which only the chaos demo sets, and it seeds the pack too', () => {
    const url = { DATABASE_URL: 'postgres://u:p@h:5432/d' };
    const production = { ...url, RELAY_PROFILE: 'production' };
    expect(loadMigrateConfig({ ...production, RELAY_SEED_DEMO: 'true' })).toMatchObject({
      seed: true,
      showcase: false,
    });
    expect(loadMigrateConfig({ ...production, RELAY_SEED_DEMO: 'showcase' })).toMatchObject({
      seed: true,
      showcase: true,
    });
    expect(loadMigrateConfig({ ...url, RELAY_SEED_DEMO: 'showcase' })).toMatchObject({
      seed: true,
      showcase: true,
    });
    expect(() => loadMigrateConfig({ ...url, RELAY_SEED_DEMO: 'yes' })).toThrow(
      /RELAY_SEED_DEMO: true, false or showcase/,
    );
  });

  it('REQ-201: the worker refuses NODE_ENV=production with no RELAY_PROFILE and agrees with the registry on OTEL_ENABLED', () => {
    expect(errorFor({ ...BASE, NODE_ENV: 'production' }).variables).toEqual(['RELAY_PROFILE']);
    const c = loadWorkerConfig({
      ...BASE,
      NODE_ENV: 'production',
      RELAY_PROFILE: 'graded',
      OTEL_ENABLED: 'true',
    });
    expect(c.profile).toBe('graded');
    expect(c.flags).toEqual([
      expect.objectContaining({ name: 'OTEL_ENABLED', value: c.otel.enabled }),
      expect.objectContaining({ name: 'RELAY_EXT_CATALOG', value: false }),
      expect.objectContaining({ name: 'RELAY_AI_STRUCTURED_OUTPUT', value: false }),
      expect.objectContaining({ name: 'RELAY_AI_GATEWAY', value: false }),
      expect.objectContaining({ name: 'RELAY_SSRF_GUARD', value: false }),
      expect.objectContaining({ name: 'RELAY_SECRETS', value: false }),
      expect.objectContaining({ name: 'RELAY_ENFORCE_LIMITS', value: false }),
      expect.objectContaining({ name: 'RELAY_NOTIFY_WAKE', value: false }),
      expect.objectContaining({ name: 'RELAY_WEBHOOKS', value: false }),
    ]);
  });

  it('REQ-207: RELAY_EXT_CATALOG on under graded stops the worker; production allows it', () => {
    expect(errorFor({ ...BASE, RELAY_EXT_CATALOG: 'true' }).variables).toEqual([
      'RELAY_EXT_CATALOG',
    ]);
    const c = loadWorkerConfig({ ...BASE, RELAY_PROFILE: 'production', RELAY_EXT_CATALOG: 'true' });
    expect(c.flags.find((f) => f.name === 'RELAY_EXT_CATALOG')).toMatchObject({
      value: true,
      source: 'env',
    });
  });

  it('REQ-428: structured output is refused under graded, needs AI_PROVIDER=direct, and is off by default', () => {
    expect(loadWorkerConfig(BASE).ai.structuredOutput).toBe(false);
    expect(errorFor({ ...BASE, RELAY_AI_STRUCTURED_OUTPUT: 'true' }).variables).toEqual([
      'RELAY_AI_STRUCTURED_OUTPUT',
    ]);
    const prod = { ...BASE, RELAY_PROFILE: 'production' };
    expect(loadWorkerConfig(prod).ai.structuredOutput).toBe(false);
    // Prism-lite and the mock refuse or ignore response_format, so only direct may send it.
    expect(errorFor({ ...prod, RELAY_AI_STRUCTURED_OUTPUT: 'true' }).variables).toEqual([
      'RELAY_AI_STRUCTURED_OUTPUT',
    ]);
    const on = loadWorkerConfig({
      ...prod,
      RELAY_AI_STRUCTURED_OUTPUT: 'true',
      AI_PROVIDER: 'direct',
      AI_MODEL: 'gpt-6-luna',
    });
    expect(on.ai.structuredOutput).toBe(true);
  });

  it('REQ-410: the AI gateway flag is refused under graded, off by default, and needs AI_PROVIDER=prism', () => {
    const gateway = (env: Record<string, string>) =>
      loadWorkerConfig(env).flags.find((f) => f.name === 'RELAY_AI_GATEWAY')?.value;
    expect(gateway(BASE)).toBe(false);
    expect(errorFor({ ...BASE, RELAY_AI_GATEWAY: 'true', AI_PROVIDER: 'prism' }).variables).toEqual(
      ['RELAY_AI_GATEWAY'],
    );
    // The v1 add-on path under graded is unchanged: Prism-lite stays an operator's choice there.
    expect(loadWorkerConfig({ ...BASE, AI_PROVIDER: 'prism' }).ai.provider).toBe('prism');
    const prod = { ...BASE, RELAY_PROFILE: 'production' };
    expect(gateway(prod)).toBe(false);
    // Under production the gateway is one switch: prism without the flag, or the flag without
    // prism, is a startup error naming the variable to fix.
    expect(errorFor({ ...prod, AI_PROVIDER: 'prism' }).variables).toEqual(['AI_PROVIDER']);
    expect(errorFor({ ...prod, RELAY_AI_GATEWAY: 'true' }).variables).toEqual(['RELAY_AI_GATEWAY']);
    const on = loadWorkerConfig({ ...prod, RELAY_AI_GATEWAY: 'true', AI_PROVIDER: 'prism' });
    expect(on.ai.provider).toBe('prism');
    expect(on.flags.find((f) => f.name === 'RELAY_AI_GATEWAY')).toMatchObject({
      value: true,
      source: 'env',
    });
  });

  it('REQ-419: the step key and trace headers go to the model only with the AI gateway on', () => {
    expect(loadWorkerConfig(BASE).ai.stepHeaders).toBe(false);
    // The v1 add-on path keeps v1's request: graded never sends the new headers.
    expect(loadWorkerConfig({ ...BASE, AI_PROVIDER: 'prism' }).ai.stepHeaders).toBe(false);
    const prod = { ...BASE, RELAY_PROFILE: 'production' };
    expect(loadWorkerConfig(prod).ai.stepHeaders).toBe(false);
    const on = loadWorkerConfig({ ...prod, RELAY_AI_GATEWAY: 'true', AI_PROVIDER: 'prism' });
    expect(on.ai.stepHeaders).toBe(true);
  });

  it('REQ-268: the SSRF guard is off under graded, on under production, and lists the mock world and forwarder', () => {
    expect(loadWorkerConfig(BASE).ssrf.enabled).toBe(false);
    expect(errorFor({ ...BASE, RELAY_SSRF_GUARD: 'true' }).variables).toEqual(['RELAY_SSRF_GUARD']);
    const prod = loadWorkerConfig({
      ...BASE,
      RELAY_PROFILE: 'production',
      MOCK_WORLD_URL: 'http://Mock-World:9210',
      WORKER_LOOPBACK_TARGET: 'mock-world:9210',
      RELAY_SSRF_ALLOWLIST: ' Billing.internal:8443 ,[fd00::5]:443,',
    });
    expect(prod.ssrf).toEqual({
      enabled: true,
      // The forwarder only as the seeds spell it: 127.0.0.1:9210 is still checked.
      allow: ['billing.internal:8443', 'fd00::5:443', 'localhost:9210', 'mock-world:9210'],
      deny: [],
    });
    // Without the forwarder, loopback stays blocked; the mock world's default port is filled in.
    const bare = loadWorkerConfig({
      ...BASE,
      RELAY_PROFILE: 'production',
      MOCK_WORLD_URL: 'https://world.example',
    });
    expect(bare.ssrf.allow).toEqual(['world.example:443']);
    const off = loadWorkerConfig({
      ...BASE,
      RELAY_PROFILE: 'production',
      RELAY_SSRF_GUARD: 'false',
    });
    expect(off.ssrf.enabled).toBe(false);
  });

  it('REQ-764: single mode keeps the allowlist and denies only what the operator lists', () => {
    const c = loadWorkerConfig({
      ...BASE,
      RELAY_PROFILE: 'production',
      MOCK_WORLD_URL: 'http://mock-world:9210',
      RELAY_SSRF_DENY: ' 203.0.113.9 , Db.Internal,10.8.0.0/16',
    });
    expect(c.ssrf).toEqual({
      enabled: true,
      allow: ['mock-world:9210'],
      deny: ['10.8.0.0/16', '203.0.113.9', 'db.internal'],
    });
    expect(loadWorkerConfig(BASE).ssrf.deny).toEqual([]);
  });

  it('REQ-764: multi mode drops every allow entry and denies the service hosts and metadata names', () => {
    const c = loadWorkerConfig({
      ...BASE,
      DATABASE_URL: 'postgres://relay:relay@Postgres:5432/relay',
      RELAY_PROFILE: 'production',
      RELAY_TENANCY: 'multi',
      MOCK_WORLD_URL: 'http://mock-world:9210',
      NOTIFY_EMAIL_URL: 'http://chaos:9211',
      AI_BASE_URL: 'http://prism:8080/v1',
      WORKER_LOOPBACK_TARGET: 'mock-world:9210',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://jaeger:4318',
      RELAY_SSRF_DENY: '203.0.113.9',
      RELAY_EMAIL_TRANSPORT: 'smtp',
      RELAY_SMTP_URL: 'smtps://relay@mail.example.com',
      RELAY_EMAIL_FROM: 'Relay <relay@example.com>',
    });
    expect(c.ssrf.enabled).toBe(true);
    // Every service URL counts, a multi-host libpq URL host by host, and a public metrics bind too.
    const more = loadWorkerConfig({
      ...BASE,
      DATABASE_URL: 'postgres://relay:relay@db1,db2:5432/relay',
      DATABASE_LISTEN_URL: 'postgres://relay:relay@pg-direct:5432/relay',
      RELAY_PROFILE: 'production',
      RELAY_TENANCY: 'multi',
      RELAY_EMAIL_TRANSPORT: 'smtp',
      RELAY_EMAIL_FROM: 'Relay <relay@example.com>',
      RELAY_SMTP_URL: 'smtp://mail.internal:25',
      METRICS_HOST: '198.51.7.4',
    }).ssrf.deny;
    for (const host of ['db1', 'db2', 'pg-direct', 'mail.internal', '198.51.7.4']) {
      expect(more, host).toContain(host);
    }
    expect(c.ssrf.allow).toEqual([]);
    expect(c.ssrf.deny).toEqual([
      '127.0.0.1',
      '203.0.113.9',
      'chaos',
      'instance-data',
      'instance-data.ec2.internal',
      'jaeger',
      'mail.example.com',
      'metadata',
      'metadata.goog',
      'metadata.google.internal',
      'mock-world',
      'postgres',
      'prism',
    ]);
  });

  it('REQ-764: multi mode refuses the guard off and any private-target allowlist', () => {
    const multi = {
      ...BASE,
      RELAY_PROFILE: 'production',
      RELAY_TENANCY: 'multi',
      RELAY_EMAIL_TRANSPORT: 'smtp',
      RELAY_SMTP_URL: 'smtps://relay@mail.example.com',
      RELAY_EMAIL_FROM: 'Relay <relay@example.com>',
    };
    expect(errorFor({ ...multi, RELAY_SSRF_GUARD: 'false' }).variables).toContain(
      'RELAY_SSRF_GUARD',
    );
    expect(errorFor({ ...multi, RELAY_SSRF_ALLOWLIST: 'billing.internal:8443' }).variables).toEqual(
      ['RELAY_SSRF_ALLOWLIST'],
    );
    // Graded never reaches multi: the REQ-701 tenancy refuses it, so the SSRF policy stays single.
    expect(errorFor({ ...BASE, RELAY_TENANCY: 'multi' }).variables).toEqual(['RELAY_TENANCY']);
  });

  it('REQ-764: multi mode with the guard off reports RELAY_SSRF_GUARD once, read from the REQ-701 tenancy', () => {
    const err = errorFor({
      ...BASE,
      RELAY_PROFILE: 'production',
      RELAY_TENANCY: 'multi',
      RELAY_SSRF_GUARD: 'false',
      RELAY_EMAIL_TRANSPORT: 'smtp',
      RELAY_SMTP_URL: 'smtps://relay@mail.example.com',
      RELAY_EMAIL_FROM: 'Relay <relay@example.com>',
    });
    expect(err.variables).toEqual(['RELAY_SSRF_GUARD']);
    const lines = err.message.split('\n').filter((l) => l.trim().startsWith('RELAY_SSRF_GUARD:'));
    expect(lines).toEqual(['  RELAY_SSRF_GUARD: must be on with RELAY_TENANCY=multi']);
  });

  it('REQ-764: RELAY_TENANCY and RELAY_SSRF_DENY reject values they do not know', () => {
    expect(errorFor({ ...BASE, RELAY_TENANCY: 'many' }).variables).toEqual(['RELAY_TENANCY']);
    for (const bad of ['host:5432', '10.0.0.0/33', 'http://x']) {
      expect(errorFor({ ...BASE, RELAY_SSRF_DENY: bad }).variables, bad).toEqual([
        'RELAY_SSRF_DENY',
      ]);
    }
  });

  it('REQ-585: NOTIFY_EMAIL_URL is unset by default, joins the SSRF allowlist, and must be a URL', () => {
    expect(loadWorkerConfig(BASE).mockWorld.notifyEmailUrl).toBeNull();
    expect(loadWorkerConfig({ ...BASE, NOTIFY_EMAIL_URL: '' }).mockWorld.notifyEmailUrl).toBeNull();
    const prod = loadWorkerConfig({
      ...BASE,
      RELAY_PROFILE: 'production',
      MOCK_WORLD_URL: 'http://mock-world:9210',
      NOTIFY_EMAIL_URL: 'http://Chaos:9211',
    });
    expect(prod.mockWorld.notifyEmailUrl).toBe('http://Chaos:9211');
    expect(prod.ssrf.allow).toEqual(['chaos:9211', 'mock-world:9210']);
    for (const bad of ['not a url', 'http://chaos:9211/']) {
      expect(errorFor({ ...BASE, NOTIFY_EMAIL_URL: bad }).variables, bad).toEqual([
        'NOTIFY_EMAIL_URL',
      ]);
    }
  });

  it('REQ-268: a RELAY_SSRF_ALLOWLIST entry that is not host:port stops the worker', () => {
    for (const bad of [
      'billing.internal',
      '1.2.3.4.5:80',
      '999.1.1.1:80',
      '[1.2.3.4]:80',
      '[:]:80',
      'http://x:80',
      'x:0',
      'x:70000',
      '10.0.0.0/8:80',
      'a b:80',
    ]) {
      expect(errorFor({ ...BASE, RELAY_SSRF_ALLOWLIST: bad }).variables, bad).toEqual([
        'RELAY_SSRF_ALLOWLIST',
      ]);
    }
  });

  it('REQ-463: the email channel credential is optional, and blank means unset', () => {
    expect(loadWorkerConfig(BASE).email.channelCredential).toBeNull();
    expect(
      loadWorkerConfig({ ...BASE, RELAY_EMAIL_CHANNEL_CREDENTIAL: '' }).email.channelCredential,
    ).toBeNull();
    expect(
      loadWorkerConfig({ ...BASE, RELAY_EMAIL_CHANNEL_CREDENTIAL: 're_test_only' }).email
        .channelCredential,
    ).toBe('re_test_only');
    expect(
      errorFor({ ...BASE, RELAY_EMAIL_CHANNEL_CREDENTIAL: 'x'.repeat(4_097) }).variables,
    ).toEqual(['RELAY_EMAIL_CHANNEL_CREDENTIAL']);
  });

  it('REQ-626: email is off by default; a transport needs one sender on one line', () => {
    expect(loadWorkerConfig(BASE).email).toEqual({
      transport: 'none',
      from: null,
      resendUrl: 'https://api.resend.com',
      smtp: { url: null, requireTls: true, timeoutMs: 10_000 },
      allowedDomains: [],
      channelCredential: null,
    });
    const on = loadWorkerConfig({
      ...BASE,
      RELAY_EMAIL_TRANSPORT: 'resend',
      RELAY_EMAIL_FROM: 'Support <support@shop.test>',
      RELAY_EMAIL_ALLOWED_DOMAINS: ' Example.com, shop.test ,',
    });
    expect(on.email).toMatchObject({
      transport: 'resend',
      from: 'Support <support@shop.test>',
      allowedDomains: ['example.com', 'shop.test'],
    });
    expect(errorFor({ ...BASE, RELAY_RESEND_URL: 'http://resend.example' }).variables).toEqual([
      'RELAY_RESEND_URL',
    ]);
    expect(errorFor({ ...BASE, RELAY_RESEND_URL: 'ws://127.0.0.1:9300' }).variables).toEqual([
      'RELAY_RESEND_URL',
    ]);
    expect(
      loadWorkerConfig({ ...BASE, RELAY_RESEND_URL: 'http://127.0.0.1:9300' }).email.resendUrl,
    ).toBe('http://127.0.0.1:9300');
    expect(errorFor({ ...BASE, RELAY_EMAIL_TRANSPORT: 'resend' }).variables).toEqual([
      'RELAY_EMAIL_FROM',
    ]);
    expect(errorFor({ ...BASE, RELAY_EMAIL_FROM: 'a@b.test\r\nBcc: c@d.test' }).variables).toEqual([
      'RELAY_EMAIL_FROM',
    ]);
    expect(errorFor({ ...BASE, RELAY_EMAIL_TRANSPORT: 'sendgrid' }).variables).toContain(
      'RELAY_EMAIL_TRANSPORT',
    );
  });

  it('REQ-627: smtp needs RELAY_SMTP_URL without a password, and requires TLS unless told not to', () => {
    const smtp = { ...BASE, RELAY_EMAIL_TRANSPORT: 'smtp', RELAY_EMAIL_FROM: 'a@shop.test' };
    expect(errorFor(smtp).variables).toEqual(['RELAY_SMTP_URL']);
    expect(errorFor({ ...smtp, RELAY_SMTP_URL: 'smtps://a%zz@mail.test' }).variables).toEqual([
      'RELAY_SMTP_URL',
    ]);
    expect(errorFor({ ...smtp, RELAY_SMTP_URL: 'smtp://user:pw@mail.test:587' }).variables).toEqual(
      ['RELAY_SMTP_URL'],
    );
    expect(
      loadWorkerConfig({ ...smtp, RELAY_SMTP_URL: 'smtp://relay@mail.test:587' }).email.smtp,
    ).toEqual({
      url: 'smtp://relay@mail.test:587',
      requireTls: true,
      timeoutMs: 10_000,
    });
    // Compose passes unset variables as empty strings.
    expect(
      loadWorkerConfig({
        ...BASE,
        RELAY_EMAIL_FROM: '',
        RELAY_SMTP_URL: '',
        RELAY_EMAIL_TRANSPORT: 'none',
      }).email,
    ).toMatchObject({ from: null, smtp: { url: null } });
    expect(errorFor({ ...smtp, RELAY_SMTP_URL: '' }).variables).toEqual(['RELAY_SMTP_URL']);
    expect(
      loadWorkerConfig({
        ...smtp,
        RELAY_SMTP_URL: 'smtp://mailpit:1025',
        RELAY_SMTP_REQUIRE_TLS: 'false',
      }).email.smtp.requireTls,
    ).toBe(false);
    // A user means AUTH, which must not cross a connection that never upgraded.
    const clear = {
      ...smtp,
      RELAY_SMTP_URL: 'smtp://relay@mail.test:587',
      RELAY_SMTP_REQUIRE_TLS: 'false',
    };
    expect(errorFor(clear).variables).toEqual(['RELAY_SMTP_REQUIRE_TLS']);
    // Spellings the URL parser still reads as having a user are refused here too, by name.
    for (const url of [' smtp://relay@mail.test', 'SMTP://relay@mail.test', 'smtp:\t//relay@h']) {
      expect(errorFor({ ...clear, RELAY_SMTP_URL: url }).variables).toContain(
        'RELAY_SMTP_REQUIRE_TLS',
      );
    }
    expect(
      loadWorkerConfig({ ...clear, RELAY_SMTP_URL: 'smtps://relay@mail.test' }).email.smtp.url,
    ).toBe('smtps://relay@mail.test');
  });

  it('REQ-268: an allowlist IP entry is stored the way a request URL spells it, so it can match', () => {
    const c = loadWorkerConfig({
      ...BASE,
      RELAY_PROFILE: 'production',
      RELAY_SSRF_ALLOWLIST: '010.0.0.5:80,[FD00:0:0::5]:8443',
    });
    expect(c.ssrf.allow).toEqual(['8.0.0.5:80', 'fd00::5:8443', 'localhost:9210']);
  });

  it('REQ-236: wake-up listens on DATABASE_LISTEN_URL, else DATABASE_URL, and never under graded', () => {
    expect(loadWorkerConfig({ ...BASE, WORKER_ID: 'w1' }).notifyWake).toBeNull();
    expect(errorFor({ ...BASE, RELAY_NOTIFY_WAKE: 'true' }).variables).toEqual([
      'RELAY_NOTIFY_WAKE',
    ]);
    const prod = loadWorkerConfig({ ...BASE, WORKER_ID: 'w1', RELAY_PROFILE: 'production' });
    expect(prod.notifyWake).toEqual({
      connectionString: BASE.DATABASE_URL,
      applicationName: 'relay-worker-listen:w1',
    });
    const direct = 'postgres://relay:relay@db-direct:5432/relay';
    expect(
      loadWorkerConfig({
        ...BASE,
        WORKER_ID: 'w1',
        RELAY_PROFILE: 'production',
        DATABASE_LISTEN_URL: direct,
      }).notifyWake?.connectionString,
    ).toBe(direct);
    expect(
      loadWorkerConfig({ ...BASE, RELAY_PROFILE: 'production', RELAY_NOTIFY_WAKE: 'false' })
        .notifyWake,
    ).toBeNull();
    expect(errorFor({ ...BASE, DATABASE_LISTEN_URL: 'mysql://x' }).variables).toEqual([
      'DATABASE_LISTEN_URL',
    ]);
  });

  it('REQ-237: the worker refuses webhooks without the secrets store, and under graded', () => {
    const PROD = { ...BASE, RELAY_PROFILE: 'production' };
    expect(errorFor({ ...PROD, RELAY_WEBHOOKS: 'true' }).variables).toEqual(['RELAY_WEBHOOKS']);
    expect(errorFor({ ...BASE, RELAY_WEBHOOKS: 'true' }).variables).toEqual(['RELAY_WEBHOOKS']);
    const c = loadWorkerConfig({
      ...PROD,
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: Buffer.alloc(32, 8).toString('base64'),
      RELAY_WEBHOOKS: 'true',
    });
    expect(c.flags.find((f) => f.name === 'RELAY_WEBHOOKS')).toMatchObject({ value: true });
    // Receivers' URLs are user input, so the SSRF guard can't be off with webhooks on.
    const noGuard = errorFor({
      ...PROD,
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: Buffer.alloc(32, 8).toString('base64'),
      RELAY_WEBHOOKS: 'true',
      RELAY_SSRF_GUARD: 'false',
    });
    expect(noGuard.variables).toEqual(['RELAY_WEBHOOKS']);
    expect(noGuard.message).toContain('needs RELAY_SSRF_GUARD=true');
  });
});

describe('worker connections config (REQ-460)', () => {
  it('REQ-460: the worker refuses connections without the secrets store, and under graded', () => {
    const PROD = { ...BASE, RELAY_PROFILE: 'production' };
    expect(errorFor({ ...PROD, RELAY_CONNECTIONS: 'true' }).message).toContain(
      'needs RELAY_SECRETS=true',
    );
    expect(errorFor({ ...BASE, RELAY_CONNECTIONS: 'true' }).variables).toEqual([
      'RELAY_CONNECTIONS',
    ]);
    const c = loadWorkerConfig({
      ...PROD,
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: Buffer.alloc(32, 8).toString('base64'),
      RELAY_CONNECTIONS: 'true',
    });
    expect(c.flags.find((f) => f.name === 'RELAY_CONNECTIONS')).toMatchObject({ value: true });
  });
});

describe('worker MCP config (REQ-470)', () => {
  it('REQ-470: the worker refuses RELAY_MCP_CLIENT without connections, and under graded', () => {
    const PROD = { ...BASE, RELAY_PROFILE: 'production' };
    const KEYS = {
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: Buffer.alloc(32, 8).toString('base64'),
    };
    expect(errorFor({ ...PROD, ...KEYS, RELAY_MCP_CLIENT: 'true' }).message).toContain(
      'needs RELAY_CONNECTIONS=true',
    );
    expect(errorFor({ ...BASE, RELAY_MCP_CLIENT: 'true' }).variables).toContain('RELAY_MCP_CLIENT');
    const c = loadWorkerConfig({
      ...PROD,
      ...KEYS,
      RELAY_CONNECTIONS: 'true',
      RELAY_MCP_CLIENT: 'true',
    });
    expect(c.flags.find((f) => f.name === 'RELAY_MCP_CLIENT')).toMatchObject({ value: true });
  });
});

describe('worker AI budgets config (REQ-417)', () => {
  it('REQ-584: the worker reads retry policies only with the flag on, and never under graded', () => {
    const PROD = { ...BASE, RELAY_PROFILE: 'production' };
    expect(loadWorkerConfig(PROD).retryPolicies).toBe(false);
    expect(loadWorkerConfig({ ...PROD, RELAY_RETRY_POLICIES: 'true' }).retryPolicies).toBe(true);
    expect(errorFor({ ...BASE, RELAY_RETRY_POLICIES: 'true' }).variables).toContain(
      'RELAY_RETRY_POLICIES',
    );
  });

  it('REQ-264: the worker claims with the keyed claim only with the flag on, and never under graded', () => {
    const PROD = { ...BASE, RELAY_PROFILE: 'production' };
    expect(loadWorkerConfig(PROD).concurrencyKeys).toBe(false);
    expect(loadWorkerConfig({ ...PROD, RELAY_CONCURRENCY_KEYS: 'true' }).concurrencyKeys).toBe(
      true,
    );
    expect(errorFor({ ...BASE, RELAY_CONCURRENCY_KEYS: 'true' }).variables).toContain(
      'RELAY_CONCURRENCY_KEYS',
    );
  });

  it('REQ-742: the fair claim is on only with its flag, never under graded, and not with keys or batches', () => {
    const PROD = { ...BASE, RELAY_PROFILE: 'production' };
    expect(loadWorkerConfig(PROD).fairClaim).toBeNull();
    expect(loadWorkerConfig({ ...PROD, RELAY_FAIR_CLAIM: 'true' }).fairClaim).toEqual({
      orgCap: null,
      planCaps: false,
    });
    expect(
      loadWorkerConfig({ ...PROD, RELAY_FAIR_CLAIM: 'true', RELAY_FAIR_ORG_CAP: '4' }).fairClaim,
    ).toEqual({ orgCap: 4, planCaps: false });
    expect(errorFor({ ...BASE, RELAY_FAIR_CLAIM: 'true' }).variables).toContain('RELAY_FAIR_CLAIM');
    expect(
      errorFor({ ...PROD, RELAY_FAIR_CLAIM: 'true', RELAY_CONCURRENCY_KEYS: 'true' }).variables,
    ).toEqual(['RELAY_FAIR_CLAIM']);
    expect(
      errorFor({
        ...PROD,
        RELAY_FAIR_CLAIM: 'true',
        WORKER_CONCURRENCY: '4',
        DATABASE_POOL_MAX: '8',
        RELAY_CLAIM_BATCH: '2',
      }).variables,
    ).toEqual(['RELAY_FAIR_CLAIM']);
    const FAIR = { ...PROD, RELAY_FAIR_CLAIM: 'true' };
    expect(errorFor({ ...FAIR, RELAY_FAIR_ORG_CAP: '0' }).variables).toEqual([
      'RELAY_FAIR_ORG_CAP',
    ]);
    // Above Postgres's int range every claim would fail at the cast, so refuse it at start.
    expect(errorFor({ ...FAIR, RELAY_FAIR_ORG_CAP: '2147483648' }).variables).toEqual([
      'RELAY_FAIR_ORG_CAP',
    ]);
    expect(errorFor({ ...PROD, RELAY_FAIR_ORG_CAP: '4' }).variables).toEqual([
      'RELAY_FAIR_ORG_CAP',
    ]);
  });

  it('REQ-744: in multi mode the fair claim also holds each org to its plan running_jobs', () => {
    expect(loadWorkerConfig({ ...MULTI, RELAY_FAIR_CLAIM: 'true' }).fairClaim).toEqual({
      orgCap: null,
      planCaps: true,
    });
  });

  it('REQ-266: the worker counts throttled starts only with both flags on, and never under graded', () => {
    const PROD = { ...BASE, RELAY_PROFILE: 'production' };
    expect(errorFor({ ...PROD, RELAY_THROTTLE_KEYS: 'true' }).variables).toEqual([
      'RELAY_THROTTLE_KEYS',
    ]);
    const c = loadWorkerConfig({
      ...PROD,
      RELAY_CONCURRENCY_KEYS: 'true',
      RELAY_THROTTLE_KEYS: 'true',
    });
    expect(c.throttleKeys).toBe(true);
    expect(loadWorkerConfig(PROD).throttleKeys).toBe(false);
    expect(errorFor({ ...BASE, RELAY_THROTTLE_KEYS: 'true' }).variables).toContain(
      'RELAY_THROTTLE_KEYS',
    );
  });

  it('REQ-417: the worker holds against budgets only with the cost ledger on, and never under graded', () => {
    const PROD = { ...BASE, RELAY_PROFILE: 'production' };
    expect(errorFor({ ...PROD, RELAY_AI_BUDGETS: 'true' }).message).toContain(
      'needs RELAY_COST_LEDGER=true',
    );
    expect(errorFor({ ...BASE, RELAY_AI_BUDGETS: 'true' }).variables).toContain('RELAY_AI_BUDGETS');
    expect(loadWorkerConfig(PROD).aiBudgets).toBe(false);
    expect(
      loadWorkerConfig({ ...PROD, RELAY_COST_LEDGER: 'true', RELAY_AI_BUDGETS: 'true' }).aiBudgets,
    ).toBe(true);
  });
});

describe('multi-mode AI keys (REQ-754)', () => {
  const PRISM = { AI_PROVIDER: 'prism', RELAY_AI_GATEWAY: 'true' };

  it('REQ-754: a multi-mode worker with a real key needs the cost ledger, so operator-key spend is metered', () => {
    const err = errorFor({ ...MULTI, ...PRISM });
    expect(err.variables).toEqual(['RELAY_COST_LEDGER']);
    expect(err.message).toContain(
      'RELAY_COST_LEDGER: must be on with RELAY_TENANCY=multi and AI_PROVIDER=direct or prism',
    );
    expect(loadWorkerConfig({ ...MULTI, ...PRISM, RELAY_COST_LEDGER: 'true' }).tenancy).toBe(
      'multi',
    );
    // A mock worker spends no key, and single mode is as before.
    expect(loadWorkerConfig(MULTI).costLedger).toBe(false);
    expect(loadWorkerConfig({ ...BASE, RELAY_PROFILE: 'production', ...PRISM }).costLedger).toBe(
      false,
    );
  });

  it('REQ-754: AI_TENANT_MOCK_URL is multi mode only and its host is denied to tenant steps', () => {
    const url = 'http://tenant-mock:9001/v1';
    expect(errorFor({ ...BASE, AI_TENANT_MOCK_URL: url }).variables).toEqual([
      'AI_TENANT_MOCK_URL',
    ]);
    const c = loadWorkerConfig({
      ...MULTI,
      ...PRISM,
      RELAY_COST_LEDGER: 'true',
      AI_TENANT_MOCK_URL: url,
    });
    expect(c.ai.tenantMockUrl).toBe(url);
    expect(c.ssrf.deny).toContain('tenant-mock');
    expect(loadWorkerConfig(BASE).ai.tenantMockUrl).toBeNull();
  });

  it('REQ-754: AI_TENANT_MOCK_URL is refused unless the multi-mode worker spends a real key (direct or prism)', () => {
    const mockUrl = { AI_TENANT_MOCK_URL: 'http://tenant-mock:9001/v1' };
    const refused = [
      { ...MULTI, ...mockUrl },
      {
        ...MULTI,
        AI_PROVIDER: 'recorded',
        AI_RECORDINGS_FILE: '/tmp/recordings.jsonl',
        ...mockUrl,
      },
      { ...BASE, RELAY_PROFILE: 'production', ...PRISM, ...mockUrl },
    ];
    for (const env of refused) {
      const err = errorFor(env);
      expect(err.variables).toEqual(['AI_TENANT_MOCK_URL']);
      expect(err.message).toContain(
        'AI_TENANT_MOCK_URL: needs RELAY_TENANCY=multi and AI_PROVIDER=direct or prism',
      );
    }
  });
});

describe('worker Teams bot config (REQ-462)', () => {
  const WEBHOOKS = {
    ...BASE,
    RELAY_PROFILE: 'production',
    RELAY_SECRETS: 'true',
    RELAY_SECRETS_KEK: Buffer.alloc(32, 8).toString('base64'),
    RELAY_WEBHOOKS: 'true',
  };
  const BOT = {
    RELAY_TEAMS_APP_ID: '0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0',
    RELAY_TEAMS_TENANT_ID: '11111111-2222-3333-4444-555555555555',
  };

  it('REQ-462: with the flag on, the worker needs the bot registration and webhooks, never under graded', () => {
    expect(loadWorkerConfig(WEBHOOKS).teams).toBeNull();
    expect(errorFor({ ...WEBHOOKS, RELAY_TEAMS_APPROVALS: 'true' }).variables).toEqual([
      'RELAY_TEAMS_APP_ID',
      'RELAY_TEAMS_APP_PASSWORD',
      'RELAY_TEAMS_TENANT_ID',
    ]);
    const noHooks = errorFor({
      ...BASE,
      RELAY_PROFILE: 'production',
      RELAY_TEAMS_APPROVALS: 'true',
      RELAY_TEAMS_APP_PASSWORD: 'x'.repeat(20),
      ...BOT,
    });
    expect(noHooks.message).toContain('needs RELAY_WEBHOOKS=true');
    expect(errorFor({ ...BASE, RELAY_TEAMS_APPROVALS: 'true', ...BOT }).variables).toContain(
      'RELAY_TEAMS_APPROVALS',
    );
    expect(
      loadWorkerConfig({
        ...WEBHOOKS,
        RELAY_TEAMS_APPROVALS: 'true',
        RELAY_TEAMS_APP_PASSWORD: 'x'.repeat(20),
        ...BOT,
      }).teams,
    ).toEqual({
      appId: '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0',
      appPassword: 'x'.repeat(20),
      tenantId: '11111111-2222-3333-4444-555555555555',
    });
  });

  it('REQ-462: the bot password can come from a file and never shows in an error', () => {
    const read = (p: string): string => (p === '/run/secrets/teams' ? 'p'.repeat(24) : '');
    const c = loadWorkerConfig(
      {
        ...WEBHOOKS,
        RELAY_TEAMS_APPROVALS: 'true',
        RELAY_TEAMS_APP_PASSWORD_FILE: '/run/secrets/teams',
        ...BOT,
      },
      read,
    );
    expect(c.teams?.appPassword).toBe('p'.repeat(24));
    const short = errorFor({
      ...WEBHOOKS,
      RELAY_TEAMS_APPROVALS: 'true',
      RELAY_TEAMS_APP_PASSWORD: 'short-secret',
      ...BOT,
    });
    expect(short.variables).toEqual(['RELAY_TEAMS_APP_PASSWORD']);
    expect(short.message).not.toContain('short-secret');
  });
});

describe('worker secrets from files (REQ-276)', () => {
  it('REQ-276: the model key can come from AI_API_KEY_FILE, but not alongside AI_API_KEY', () => {
    const read = (p: string): string => (p === '/run/secrets/ai' ? 'file-key\n' : '');
    const noKey = { DATABASE_URL: BASE.DATABASE_URL, AI_MODEL: BASE.AI_MODEL };
    expect(loadWorkerConfig({ ...noKey, AI_API_KEY_FILE: '/run/secrets/ai' }, read).ai.apiKey).toBe(
      'file-key',
    );
    expect(errorFor({ ...BASE, AI_API_KEY_FILE: '/run/secrets/ai' }).variables).toEqual([
      'AI_API_KEY',
    ]);
  });
});

describe('worker OTLP export config (REQ-274)', () => {
  it('REQ-274: carries the export headers, timeout and sampler to tracing', () => {
    const c = loadWorkerConfig({
      ...BASE,
      OTEL_EXPORTER_OTLP_HEADERS: 'authorization=Bearer%20k_throwaway',
      OTEL_EXPORTER_OTLP_TIMEOUT: '3000',
    });
    expect(c.otel.export).toEqual({
      endpoint: 'http://localhost:4318',
      preset: null,
      headers: { authorization: 'Bearer k_throwaway' },
      timeoutMs: 3_000,
      sampler: 'parentbased_always_on',
      samplerArg: null,
    });
  });

  it('REQ-474: a preset sets the endpoint and auth header tracing uses', () => {
    const c = loadWorkerConfig({
      ...BASE,
      RELAY_OTLP_PRESET: 'honeycomb',
      RELAY_OTLP_PRESET_KEY: 'k_throwaway',
      RELAY_OTLP_PRESET_REGION: 'eu',
    });
    expect(c.otel.enabled).toBe(false);
    expect(c.otel.endpoint).toBe('https://api.eu1.honeycomb.io');
    expect(c.otel.export).toMatchObject({
      preset: 'honeycomb',
      headers: { 'x-honeycomb-team': 'k_throwaway' },
    });
  });

  it('REQ-474: a half-set preset stops the boot, naming the variable and never quoting the key', () => {
    const err = errorFor({
      ...BASE,
      RELAY_OTLP_PRESET: 'grafana',
      RELAY_OTLP_PRESET_KEY: 'k_throwaway',
      RELAY_OTLP_PRESET_INSTANCE: '42',
    });
    expect(err.variables).toEqual(['RELAY_OTLP_PRESET_ENDPOINT']);
    expect(err.message).not.toContain('k_throwaway');
  });

  it('REQ-474: Sentry is off by default and on with a DSN, the environment defaulting to the profile', () => {
    expect(loadWorkerConfig({ ...BASE }).errors).toBeNull();
    const dsn = 'https://k_throwaway@o1.ingest.sentry.io/42';
    const c = loadWorkerConfig({ ...BASE, SENTRY_DSN: dsn });
    expect(c.errors).toEqual({ dsn, environment: c.profile });
    const err = errorFor({ ...BASE, SENTRY_DSN: 'https://o1.ingest.sentry.io/k_throwaway' });
    expect(err.variables).toEqual(['SENTRY_DSN']);
    expect(err.message).not.toContain('k_throwaway');
  });

  it('REQ-274: a bad export variable stops the boot, naming it and never quoting the value', () => {
    const err = errorFor({ ...BASE, OTEL_EXPORTER_OTLP_HEADERS: 'k_throwaway' });
    expect(err.variables).toEqual(['OTEL_EXPORTER_OTLP_HEADERS']);
    expect(err.message).not.toContain('k_throwaway');
    expect(errorFor({ ...BASE, OTEL_TRACES_SAMPLER: 'xray' }).variables).toEqual([
      'OTEL_TRACES_SAMPLER',
    ]);
  });

  it('REQ-545: ORDER_ACTION_TOKEN is off unless set, and must be at least 32 characters', () => {
    expect(loadWorkerConfig(BASE).mockWorld.orderActionToken).toBeNull();
    expect(
      loadWorkerConfig({ ...BASE, ORDER_ACTION_TOKEN: '' }).mockWorld.orderActionToken,
    ).toBeNull();
    const token = 'o'.repeat(32);
    expect(
      loadWorkerConfig({ ...BASE, ORDER_ACTION_TOKEN: token }).mockWorld.orderActionToken,
    ).toBe(token);
    expect(errorFor({ ...BASE, ORDER_ACTION_TOKEN: 'short' }).variables).toEqual([
      'ORDER_ACTION_TOKEN',
    ]);
    expect(errorFor({ ...BASE, ORDER_ACTION_TOKEN: `${token} x` }).variables).toEqual([
      'ORDER_ACTION_TOKEN',
    ]);
    const read = (path: string): string => {
      if (path !== '/run/secrets/order-action') throw new Error(path);
      return `${token}\n`;
    };
    expect(
      loadWorkerConfig({ ...BASE, ORDER_ACTION_TOKEN_FILE: '/run/secrets/order-action' }, read)
        .mockWorld.orderActionToken,
    ).toBe(token);
  });
});

describe('worker per-node model choice (REQ-289)', () => {
  const PROD = { ...BASE, RELAY_PROFILE: 'production' };
  const ON = {
    ...PROD,
    RELAY_AI_NODE_MODELS: 'true',
    AI_MODEL_ALLOWLIST: 'beta-large, gamma-mini',
    AI_NODE_MODELS: '{"wf_support_triage/classify": "beta-large"}',
  };

  it('REQ-289: choices load as a map with AI_MODEL always on the allowlist', () => {
    const models = loadWorkerConfig(ON).ai.nodeModels;
    expect(models?.byNode).toEqual(new Map([['wf_support_triage/classify', 'beta-large']]));
    expect([...(models?.allowed ?? [])].sort()).toEqual(
      [BASE.AI_MODEL, 'beta-large', 'gamma-mini'].sort(),
    );
    expect(loadWorkerConfig(PROD).ai.nodeModels).toBeNull();
  });

  it('REQ-289: a choice outside the allowlist refuses to start, naming the node', () => {
    const err = errorFor({ ...ON, AI_NODE_MODELS: '{"wf_a/n1": "beta-large", "wf_a/n2": "huge"}' });
    expect(err.variables).toEqual(['AI_NODE_MODELS']);
    expect(err.message).toContain("wf_a/n2 names 'huge', which isn't in AI_MODEL_ALLOWLIST");
  });

  it('REQ-289: malformed choices and keys refuse to start', () => {
    expect(errorFor({ ...ON, AI_NODE_MODELS: '[1]' }).variables).toEqual(['AI_NODE_MODELS']);
    expect(errorFor({ ...ON, AI_NODE_MODELS: 'nope' }).variables).toEqual(['AI_NODE_MODELS']);
    expect(errorFor({ ...ON, AI_NODE_MODELS: '{"classify": "beta-large"}' }).message).toContain(
      'workflow_id/node_id',
    );
    expect(errorFor({ ...ON, AI_MODEL_ALLOWLIST: ' , ' }).variables).toContain(
      'AI_MODEL_ALLOWLIST',
    );
  });

  it('REQ-289: the settings need the flag, and the flag is refused under graded', () => {
    expect(errorFor({ ...PROD, AI_NODE_MODELS: '{}' }).message).toContain(
      'needs RELAY_AI_NODE_MODELS=true',
    );
    expect(errorFor({ ...PROD, AI_MODEL_ALLOWLIST: 'beta-large' }).variables).toEqual([
      'AI_MODEL_ALLOWLIST',
    ]);
    expect(errorFor({ ...BASE, RELAY_AI_NODE_MODELS: 'true' }).variables).toContain(
      'RELAY_AI_NODE_MODELS',
    );
    expect(errorFor({ ...PROD, RELAY_AI_NODE_MODELS: 'true' }).message).toContain(
      'AI_MODEL_ALLOWLIST: is required',
    );
  });

  it('REQ-289: with the direct provider every allowed model must be one pinned model', () => {
    const direct = { ...ON, AI_PROVIDER: 'direct', AI_MODEL: 'gpt-6-luna' };
    expect(loadWorkerConfig(direct).ai.nodeModels).not.toBeNull();
    expect(errorFor({ ...direct, AI_MODEL_ALLOWLIST: 'beta-large,gpt-latest' }).message).toContain(
      'AI_MODEL_ALLOWLIST: gpt-latest',
    );
    expect(
      errorFor({ ...direct, AI_MODEL_ALLOWLIST: 'beta-large,openrouter/auto' }).variables,
    ).toEqual(['AI_MODEL_ALLOWLIST']);
  });
});

describe('email approval links (REQ-464)', () => {
  const READY = {
    ...BASE,
    RELAY_PROFILE: 'production',
    RELAY_EMAIL_APPROVALS: 'true',
    RELAY_APPROVAL_LINK_SECRET: 'k'.repeat(32),
    RELAY_PUBLIC_URL: 'https://relay.example.com/',
  };

  it('REQ-464: workers sign links with the shared secret and need the public https URL', () => {
    expect(loadWorkerConfig(READY).approvalLinks).toEqual({
      secret: 'k'.repeat(32),
      publicUrl: 'https://relay.example.com',
    });
    expect(loadWorkerConfig({ ...READY, RELAY_EMAIL_APPROVALS: 'false' }).approvalLinks).toBeNull();
    const without = (name: keyof typeof READY) =>
      errorFor(Object.fromEntries(Object.entries(READY).filter(([k]) => k !== name))).variables;
    expect(without('RELAY_APPROVAL_LINK_SECRET')).toEqual(['RELAY_APPROVAL_LINK_SECRET']);
    expect(without('RELAY_PUBLIC_URL')).toEqual(['RELAY_PUBLIC_URL']);
    for (const url of [
      'http://relay.example.com',
      'https://relay.example.com/#x',
      'https://relay.example.com/?a=1',
    ])
      expect(errorFor({ ...READY, RELAY_PUBLIC_URL: url }).variables).toEqual(['RELAY_PUBLIC_URL']);
  });
});

describe('worker knowledge base embeddings (REQ-475)', () => {
  const ON = { ...BASE, RELAY_PROFILE: 'production', RELAY_KNOWLEDGE_BASE: 'true' };
  const OPENAI = {
    ...ON,
    EMBEDDINGS_PROVIDER: 'openai',
    EMBEDDINGS_BASE_URL: 'https://embeddings.example.com/v1',
    EMBEDDINGS_MODEL: 'text-embedding-3-small',
    EMBEDDINGS_API_KEY: 'placeholder-key',
  };

  it('REQ-475: the worker reads the same embeddings settings as the api, only with the flag on', () => {
    expect(loadWorkerConfig(ON).embeddings).toMatchObject({ EMBEDDINGS_PROVIDER: 'mock' });
    expect(loadWorkerConfig(OPENAI).embeddings).toMatchObject({
      EMBEDDINGS_PROVIDER: 'openai',
      EMBEDDINGS_MODEL: 'text-embedding-3-small',
    });
    // Off, even malformed values are inert.
    expect(
      loadWorkerConfig({
        ...ON,
        RELAY_KNOWLEDGE_BASE: 'false',
        EMBEDDINGS_PROVIDER: 'nope',
        EMBEDDINGS_BASE_URL: 'http://plain.example.com',
      }).embeddings,
    ).toBeNull();
    // The key can come from a file, like the worker's other secrets.
    const rest = Object.fromEntries(
      Object.entries(OPENAI).filter(([k]) => k !== 'EMBEDDINGS_API_KEY'),
    );
    expect(
      loadWorkerConfig({ ...rest, EMBEDDINGS_API_KEY_FILE: '/run/secrets/embed' }, () => 'k\n')
        .embeddings,
    ).toMatchObject({ EMBEDDINGS_API_KEY: 'k' });
  });

  it('REQ-475: openai needs its settings and https, and graded refuses the flag', () => {
    const without = Object.fromEntries(
      Object.entries(OPENAI).filter(([k]) => k !== 'EMBEDDINGS_MODEL'),
    );
    expect(errorFor(without).variables).toEqual(['EMBEDDINGS_MODEL']);
    expect(
      errorFor({ ...OPENAI, EMBEDDINGS_BASE_URL: 'http://embeddings.example.com/v1' }).variables,
    ).toEqual(['EMBEDDINGS_BASE_URL']);
    expect(errorFor({ ...ON, RELAY_PROFILE: 'graded' }).variables).toContain(
      'RELAY_KNOWLEDGE_BASE',
    );
  });
});

describe('REQ-377: GenAI message capture on spans', () => {
  const CAPTURE = 'OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT';
  it('REQ-377: capture is off by default and on only with tracing on under production', () => {
    expect(loadWorkerConfig(BASE).otel.captureAiContent).toBe(false);
    expect(
      loadWorkerConfig({
        ...BASE,
        RELAY_PROFILE: 'production',
        OTEL_ENABLED: 'true',
        [CAPTURE]: 'true',
      }).otel.captureAiContent,
    ).toBe(true);
  });

  it('REQ-377: capture is refused with tracing off or under graded, naming the variable', () => {
    expect(errorFor({ ...BASE, RELAY_PROFILE: 'production', [CAPTURE]: 'true' }).variables).toEqual(
      [CAPTURE],
    );
    expect(
      errorFor({ ...BASE, RELAY_PROFILE: 'graded', OTEL_ENABLED: 'true', [CAPTURE]: 'true' })
        .variables,
    ).toEqual([CAPTURE]);
    // No profile set is graded.
    expect(errorFor({ ...BASE, OTEL_ENABLED: 'true', [CAPTURE]: 'true' }).variables).toEqual([
      CAPTURE,
    ]);
    expect(errorFor({ ...BASE, [CAPTURE]: 'yes' }).variables).toEqual([CAPTURE]);
  });
});

describe('org egress exception (REQ-719 part two)', () => {
  const MULTI = {
    ...BASE,
    RELAY_PROFILE: 'production',
    RELAY_TENANCY: 'multi',
    RELAY_EMAIL_TRANSPORT: 'smtp',
    RELAY_SMTP_URL: 'smtps://relay@mail.example.com',
    RELAY_EMAIL_FROM: 'Relay <relay@example.com>',
    MOCK_WORLD_URL: 'http://mock-world:9210',
  };
  const VAR = 'RELAY_ORG_EGRESS_ALLOW';

  it('REQ-719: parses an org id and its host:port pairs, in the guard spelling, sorted', () => {
    const c = loadWorkerConfig({
      ...MULTI,
      [VAR]: ' org_trial = Mock-World:9210, mock-github:9213,[fd00::5]:443, ',
    });
    expect(c.orgEgress).toEqual({
      orgId: 'org_trial',
      allow: ['fd00::5:443', 'mock-github:9213', 'mock-world:9210'],
      // The services the exception refuses by address, the metrics listener on its own port.
      services: [
        '127.0.0.1:80',
        '127.0.0.1:9464',
        'localhost:5432',
        'localhost:9001',
        'mail.example.com:465',
      ],
    });
    // The rest of the guard is as multi mode has it: no allowlist, the service hosts denied.
    expect(c.ssrf.allow).toEqual([]);
    expect(c.ssrf.deny).toContain('mock-world');
    expect(loadWorkerConfig(MULTI).orgEgress).toBeNull();
    expect(loadWorkerConfig({ ...MULTI, [VAR]: '' }).orgEgress).toBeNull();
  });

  it('REQ-719: a malformed value stops the worker without echoing it', () => {
    for (const bad of [
      'org_trial',
      'org_trial=',
      '=mock-world:9210',
      'Org_Trial=mock-world:9210',
      'ws_trial=mock-world:9210',
      'org_trial=mock-world',
      'org_trial=mock-world:0',
      'org_trial=mock-world:65536',
      'org_trial=*.internal:80',
      'org_trial=10.0.0.0/8:80',
      'org_trial=http://mock-world:9210',
      'org_trial=a:1;org_b=b:2',
      'org_trial=a:1=b:2',
    ]) {
      const err = errorFor({ ...MULTI, [VAR]: bad });
      expect(err.variables, bad).toEqual([VAR]);
      expect(err.message, bad).not.toContain(bad);
    }
  });

  it('REQ-719: single mode and the graded profile refuse it; single mode keeps RELAY_SSRF_ALLOWLIST', () => {
    const value = 'org_trial=mock-world:9210';
    const single = errorFor({ ...BASE, RELAY_PROFILE: 'production', [VAR]: value });
    expect(single.variables).toEqual([VAR]);
    expect(single.message).toContain(`${VAR}: needs RELAY_TENANCY=multi`);
    const graded = errorFor({ ...BASE, [VAR]: value });
    expect(graded.variables).toEqual([VAR]);
    expect(graded.message).toContain(`${VAR}: is refused under the graded profile`);
    // Single mode is unchanged: its allowlist still works and no exception is built.
    const c = loadWorkerConfig({
      ...BASE,
      RELAY_PROFILE: 'production',
      MOCK_WORLD_URL: 'http://mock-world:9210',
      RELAY_SSRF_ALLOWLIST: 'mock-github:9213',
    });
    expect(c.ssrf).toEqual({
      enabled: true,
      allow: ['mock-github:9213', 'mock-world:9210'],
      deny: [],
    });
    expect(c.orgEgress).toBeNull();
  });

  it('REQ-719: the services kept out by address split libpq host lists and cover a wildcard metrics bind', () => {
    const c = loadWorkerConfig({
      ...MULTI,
      DATABASE_URL: 'postgres://relay:relay@db1,db2/relay',
      RELAY_SMTP_URL: 'smtp://relay-mail',
      METRICS_HOST: '0.0.0.0',
      [VAR]: 'org_trial=mock-world:9210',
    });
    expect(c.orgEgress?.services).toEqual(
      expect.arrayContaining([
        'db1:5432',
        'db2:5432',
        'relay-mail:587',
        'localhost:9464',
        '127.0.0.1:9464',
        `${hostname().toLowerCase()}:9464`,
      ]),
    );
    expect(c.orgEgress?.services).not.toContain('0.0.0.0:9464');
  });

  it('REQ-719: a host REQ-764 protects is refused at start; the mock world and email relay are not', () => {
    const stack = {
      ...MULTI,
      DATABASE_URL: 'postgres://relay:relay@postgres:5432/relay',
      DATABASE_LISTEN_URL: 'postgres://relay:relay@pg-direct:5432/relay',
      AI_BASE_URL: 'http://mock-llm:9001/v1',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://jaeger:4318',
      METRICS_HOST: '198.51.7.4',
      WORKER_LOOPBACK_TARGET: 'forwarder:9210',
      NOTIFY_EMAIL_URL: 'http://chaos:9211',
      RELAY_SSRF_DENY: '203.0.113.9,self.example,10.8.0.0/16',
    };
    for (const host of [
      'postgres',
      'Postgres',
      'pg-direct',
      'mock-llm',
      'mail.example.com',
      'jaeger',
      '198.51.7.4',
      'forwarder',
      'metadata',
      'metadata.google.internal',
      'instance-data.ec2.internal',
      '169.254.169.254',
      '[fd00:ec2::254]',
      '203.0.113.9',
      'self.example',
      '10.8.1.2',
      // NAT64 for 10.8.1.2: the guard unwraps it, so start does too.
      '[64:ff9b::a08:102]',
    ]) {
      const err = errorFor({ ...stack, [VAR]: `org_trial=mock-world:9210,${host}:80` });
      expect(err.variables, host).toEqual([VAR]);
      expect(err.message, host).toContain(
        `${VAR}: must not name a host the SSRF guard protects (REQ-764)`,
      );
    }
    expect(
      loadWorkerConfig({ ...stack, [VAR]: 'org_trial=mock-world:9210,chaos:9211' }).orgEgress,
    ).toEqual({
      orgId: 'org_trial',
      allow: ['chaos:9211', 'mock-world:9210'],
      services: [
        '198.51.7.4:80',
        '198.51.7.4:9464',
        'forwarder:9210',
        'jaeger:4318',
        'mail.example.com:465',
        'mock-llm:9001',
        'pg-direct:5432',
        'postgres:5432',
      ],
    });
  });
});
