import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  loadWorkerConfig,
  MIGRATE_ENV_SCHEMA,
  loadMigrateConfig,
  WORKER_ENV_SCHEMA,
} from '../../src/config.js';

const BASE = {
  DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
  AI_MODEL: 'alpha-small',
  AI_API_KEY: 'mock-key',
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
  it('REQ-070: fills the SAD section 13 defaults, with the D-025 lease numbers', () => {
    const c = loadWorkerConfig({ ...BASE, WORKER_ID: 'w1' });
    expect(c.lease).toEqual({ owner: 'w1', leaseMs: 20_000, heartbeatMs: 5_000, maxReclaims: 10 });
    expect(c.runner).toEqual({ pollMs: 500, concurrency: 1, drainMs: 30_000, auditSealMs: 10_000 });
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
    expect(loadMigrateConfig(url)).toEqual({ databaseUrl: url.DATABASE_URL, seed: true });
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
      expect.objectContaining({ name: 'RELAY_SSRF_GUARD', value: false }),
      expect.objectContaining({ name: 'RELAY_SECRETS', value: false }),
      expect.objectContaining({ name: 'RELAY_ENFORCE_LIMITS', value: false }),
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

  it('REQ-626: email is off by default; a transport needs one sender on one line', () => {
    expect(loadWorkerConfig(BASE).email).toEqual({
      transport: 'none',
      from: null,
      resendUrl: 'https://api.resend.com',
      smtp: { url: null, requireTls: true, timeoutMs: 10_000 },
      allowedDomains: [],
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
});

describe('worker OTLP export config (REQ-274)', () => {
  it('REQ-274: carries the export headers, timeout and sampler to tracing', () => {
    const c = loadWorkerConfig({
      ...BASE,
      OTEL_EXPORTER_OTLP_HEADERS: 'authorization=Bearer%20k_throwaway',
      OTEL_EXPORTER_OTLP_TIMEOUT: '3000',
    });
    expect(c.otel.export).toEqual({
      headers: { authorization: 'Bearer k_throwaway' },
      timeoutMs: 3_000,
      sampler: 'parentbased_always_on',
      samplerArg: null,
    });
  });

  it('REQ-274: a bad export variable stops the boot, naming it and never quoting the value', () => {
    const err = errorFor({ ...BASE, OTEL_EXPORTER_OTLP_HEADERS: 'k_throwaway' });
    expect(err.variables).toEqual(['OTEL_EXPORTER_OTLP_HEADERS']);
    expect(err.message).not.toContain('k_throwaway');
    expect(errorFor({ ...BASE, OTEL_TRACES_SAMPLER: 'xray' }).variables).toEqual([
      'OTEL_TRACES_SAMPLER',
    ]);
  });
});
