import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  API_ENV_SCHEMA,
  ConfigError,
  demoSweepProblem,
  loadApiConfig,
  MIN_TOKEN_LENGTH,
  purgeDatabaseOf,
  secretToolValueFromProcess,
} from '../../src/config.js';

const STRONG = 'k'.repeat(MIN_TOKEN_LENGTH);
// A self-signed certificate made for this test; only the certificate, its key was never kept.
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIDFzCCAf+gAwIBAgIUG9kvduApzOST96y9STVOmzX/1qMwDQYJKoZIhvcNAQEL
BQAwGzEZMBcGA1UEAwwQaWRwLmV4YW1wbGUudGVzdDAeFw0yNjEyMTAwODUwMTZa
Fw0zNjEyMDcwODUwMTZaMBsxGTAXBgNVBAMMEGlkcC5leGFtcGxlLnRlc3QwggEi
MA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQDUVQefbohYGSbTB8Jm0fjUykqm
nhPH9JFJ5Xff5ehGciWXBJnPJ/jgQRr+38cBxDDiImjRo2t1h/RLAQ5euB/aBVKQ
pbPWKKPgYRj9+Tc26xQl+B49xgTP3u312uErTB6/tprfsy1lmlJf1q0U2E6bAcGO
e9Px9GzlahfoxOKy25X/cUxLOENxzjCEmH6Kk26LoVgVHKntrdus+xBvayKY0FRl
sFP8eXCvXTJeL7az1FWkVFqePF0ghVi5ldY+GNc8TZy8fkcAApwbk9LOl6bVm+Jf
n3XpDKca76Rs6BibtnXD1RSfnPQTe1ULHf2Lk6Oohe799ou99YKLj3dobg/5AgMB
AAGjUzBRMB0GA1UdDgQWBBTAJ9VnTFQObTlmzklpd0M2UO11dDAfBgNVHSMEGDAW
gBTAJ9VnTFQObTlmzklpd0M2UO11dDAPBgNVHRMBAf8EBTADAQH/MA0GCSqGSIb3
DQEBCwUAA4IBAQDFRhQEIXc6fE6HlqbUwLwkWSpFnmfAEYvGZ5JbBZWSfVZDF0u0
bl1zRtyWifAryPxvHXBqaNeXkeWH6uUpIF7pu/m13xcW+ELrWtTCOJBwrsqhkaCA
h53muiw8ZHxFHnwD55qfm6ildPYjfqtJFT/mB+y1sVVyIrHWPvBYcT3FcFEvjeBm
2MmjGc8NHEoSXoG8VKM1VkGmX7SVZ+gqYv2Hc9xb/Zf4zNVWf5DMyXF814S2vpwr
Hy/79A/JZJoS5u51c/vCYxRrFGV6t9CbRyl4UfTI1jgVWzg1sLhoNilyjcuY0Wky
8hlrlSVlZEb8sn93CoduL20G2ES7cSkX3YTG
-----END CERTIFICATE-----`;
const BASE = { DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay' };

function errorFor(env: Record<string, string>): ConfigError {
  try {
    loadApiConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return err;
    throw err;
  }
  throw new Error('config loaded');
}

describe('api config', () => {
  it('REQ-701: tenancy is single by default; multi needs production and no shared demo credentials', () => {
    const graded = loadApiConfig({ ...BASE, RELAY_DEMO_TOKEN: 'dev' });
    expect(graded.tenancy).toBe('single');
    expect(graded.flags.some((f) => f.name === 'RELAY_TENANCY')).toBe(false);
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: 'dev', RELAY_TENANCY: 'multi' }).message,
    ).toContain('RELAY_TENANCY: multi needs RELAY_PROFILE=production');
    const prod = { ...BASE, RELAY_PROFILE: 'production' };
    expect(loadApiConfig(prod).flags.find((f) => f.name === 'RELAY_TENANCY')).toMatchObject({
      value: false,
      source: 'default',
    });
    const multi = loadApiConfig({ ...prod, RELAY_TENANCY: 'multi' });
    expect(multi.tenancy).toBe('multi');
    expect(multi.flags.find((f) => f.name === 'RELAY_TENANCY')).toMatchObject({
      value: true,
      source: 'env',
    });
    expect(
      errorFor({ ...prod, RELAY_TENANCY: 'multi', RELAY_DEMO_TOKEN: STRONG }).message,
    ).toContain('RELAY_DEMO_TOKEN: must be unset with RELAY_TENANCY=multi');
    expect(
      errorFor({ ...prod, RELAY_TENANCY: 'multi', RELAY_HOSTED_DEMO: 'true' }).message,
    ).toContain('RELAY_HOSTED_DEMO: must be off with RELAY_TENANCY=multi');
  });

  it('REQ-780: RELAY_OPERATOR_USER_IDS lists the platform operators in multi mode only', () => {
    const multi = { ...BASE, RELAY_PROFILE: 'production', RELAY_TENANCY: 'multi' };
    expect(loadApiConfig(multi).operatorUserIds).toEqual([]);
    expect(
      loadApiConfig({ ...multi, RELAY_OPERATOR_USER_IDS: 'usr_op1,usr_op2,usr_op1' })
        .operatorUserIds,
    ).toEqual(['usr_op1', 'usr_op2']);
    expect(errorFor({ ...multi, RELAY_OPERATOR_USER_IDS: 'op@example.com' }).variables).toEqual([
      'RELAY_OPERATOR_USER_IDS',
    ]);
    expect(
      errorFor({ ...BASE, RELAY_PROFILE: 'production', RELAY_OPERATOR_USER_IDS: 'usr_op1' })
        .message,
    ).toContain('RELAY_OPERATOR_USER_IDS: needs RELAY_TENANCY=multi');
    expect(loadApiConfig({ ...BASE, RELAY_DEMO_TOKEN: 'dev' }).operatorUserIds).toEqual([]);
  });

  it('REQ-590: RELAY_ENVIRONMENT names the deployment under production, is ignored under graded, and must be a known name', () => {
    const prod = { ...BASE, RELAY_DEMO_TOKEN: 'dev', RELAY_PROFILE: 'production' };
    expect(loadApiConfig({ ...prod, RELAY_ENVIRONMENT: 'staging' }).environment).toBe('staging');
    expect(loadApiConfig(prod).environment).toBeNull();
    expect(
      loadApiConfig({ ...BASE, RELAY_DEMO_TOKEN: 'dev', RELAY_ENVIRONMENT: 'prod' }).environment,
    ).toBeNull();
    expect(errorFor({ ...prod, RELAY_ENVIRONMENT: 'qa' }).variables).toEqual(['RELAY_ENVIRONMENT']);
  });

  it('REQ-070: fills the SAD section 13 defaults and the api pool guards', () => {
    const c = loadApiConfig({ ...BASE, RELAY_DEMO_TOKEN: 'change-me' });
    expect(c.nodeEnv).toBe('development');
    expect(c.http).toEqual({ host: '127.0.0.1', port: 8_080, drainMs: 8_000, trustedProxies: [] });
    expect(c.database).toEqual({
      connectionString: BASE.DATABASE_URL,
      max: 10,
      applicationName: 'relay-api',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
      lockTimeoutMs: 2_000,
    });
    expect(c.nlCompilerEnabled).toBe(false);
    expect(Object.isFrozen(c)).toBe(true);
  });

  it('REQ-746: the request hold cap is off by default and set by DATABASE_HOLD_CAP_MS', () => {
    const env = { ...BASE, RELAY_DEMO_TOKEN: 'change-me' };
    expect(loadApiConfig(env).holdCapMs).toBeNull();
    expect(loadApiConfig({ ...env, DATABASE_HOLD_CAP_MS: '0' }).holdCapMs).toBeNull();
    expect(loadApiConfig({ ...env, DATABASE_HOLD_CAP_MS: '3000' }).holdCapMs).toBe(3_000);
    expect(errorFor({ ...env, DATABASE_HOLD_CAP_MS: '-1' }).variables).toEqual([
      'DATABASE_HOLD_CAP_MS',
    ]);
  });

  it('REQ-070: a missing or invalid variable fails naming the variable', () => {
    expect(errorFor({ RELAY_DEMO_TOKEN: STRONG }).variables).toEqual(['DATABASE_URL']);
    expect(errorFor(BASE).variables).toEqual(['RELAY_DEMO_TOKEN']);
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_API_PORT: 'eighty' }).variables,
    ).toEqual(['RELAY_API_PORT']);
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: STRONG, API_METRICS_PORT: '8080' }).variables,
    ).toEqual(['API_METRICS_PORT']);
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: STRONG, DATABASE_URL: 'mysql://x/y' }).message,
    ).toContain('DATABASE_URL');
  });

  it('REQ-070: change-me is refused outside development', () => {
    for (const NODE_ENV of ['test', 'production']) {
      const err = errorFor({
        ...BASE,
        NODE_ENV,
        RELAY_PROFILE: 'graded',
        RELAY_DEMO_TOKEN: 'change-me',
      });
      expect(err.variables).toEqual(['RELAY_DEMO_TOKEN']);
    }
  });

  it('REQ-079: a token shorter than 43 characters is refused outside development', () => {
    const short = 'k'.repeat(MIN_TOKEN_LENGTH - 1);
    const err = errorFor({
      ...BASE,
      NODE_ENV: 'production',
      RELAY_PROFILE: 'graded',
      RELAY_DEMO_TOKEN: short,
    });
    expect(err.variables).toEqual(['RELAY_DEMO_TOKEN']);
    expect(err.message).not.toContain(short);
    expect(
      loadApiConfig({
        ...BASE,
        NODE_ENV: 'production',
        RELAY_PROFILE: 'graded',
        RELAY_DEMO_TOKEN: STRONG,
      }).auth,
    ).toEqual({
      relayDemoToken: STRONG,
      sessionIdleSeconds: 1_800,
      sessionAbsoluteSeconds: 43_200,
      loginThrottle: { windowSeconds: 900, maxAttempts: 10, maxFailures: 5, lockSeconds: 900 },
    });
    expect(loadApiConfig({ ...BASE, RELAY_DEMO_TOKEN: short }).nodeEnv).toBe('development');
  });

  it('REQ-216: login throttle settings have bounds, and failures may not exceed attempts', () => {
    expect(
      loadApiConfig({
        ...BASE,
        RELAY_DEMO_TOKEN: 'dev',
        RELAY_LOGIN_WINDOW_MINUTES: '30',
        RELAY_LOGIN_MAX_ATTEMPTS: '20',
        RELAY_LOGIN_MAX_FAILURES: '3',
        RELAY_LOGIN_LOCK_MINUTES: '60',
      }).auth.loginThrottle,
    ).toEqual({ windowSeconds: 1_800, maxAttempts: 20, maxFailures: 3, lockSeconds: 3_600 });
    expect(
      errorFor({
        ...BASE,
        RELAY_DEMO_TOKEN: 'dev',
        RELAY_LOGIN_MAX_ATTEMPTS: '4',
        RELAY_LOGIN_MAX_FAILURES: '5',
      }).variables,
    ).toEqual(['RELAY_LOGIN_MAX_FAILURES']);
    for (const name of [
      'RELAY_LOGIN_WINDOW_MINUTES',
      'RELAY_LOGIN_MAX_ATTEMPTS',
      'RELAY_LOGIN_MAX_FAILURES',
      'RELAY_LOGIN_LOCK_MINUTES',
    ]) {
      expect(errorFor({ ...BASE, RELAY_DEMO_TOKEN: 'dev', [name]: '0' }).variables).toContain(name);
    }
  });

  it('REQ-386: reads the worker retry rule with the worker defaults, and cap must cover base', () => {
    const dev = { ...BASE, RELAY_DEMO_TOKEN: 'dev' };
    expect(loadApiConfig(dev).retry).toEqual({
      httpMaxRetries: 5,
      retryBaseMs: 2_000,
      retryCapMs: 30_000,
    });
    expect(
      loadApiConfig({ ...dev, HTTP_MAX_RETRIES: '0', RETRY_BASE_MS: '100', RETRY_CAP_MS: '100' })
        .retry,
    ).toEqual({ httpMaxRetries: 0, retryBaseMs: 100, retryCapMs: 100 });
    expect(errorFor({ ...dev, RETRY_BASE_MS: '500', RETRY_CAP_MS: '400' }).variables).toEqual([
      'RETRY_CAP_MS',
    ]);
    expect(errorFor({ ...dev, HTTP_MAX_RETRIES: '11' }).variables).toEqual(['HTTP_MAX_RETRIES']);
  });

  it('REQ-234: the limits sweeper is configured only with RELAY_ENFORCE_LIMITS, which graded refuses', () => {
    expect(loadApiConfig({ ...BASE, RELAY_DEMO_TOKEN: 'dev' }).limits).toBeNull();
    const prod = { ...BASE, RELAY_DEMO_TOKEN: 'dev', RELAY_PROFILE: 'production' };
    // On by default under production (REQ-276).
    expect(loadApiConfig(prod).limits).toEqual({ queueTtlSeconds: 86_400, sweepMs: 15_000 });
    expect(loadApiConfig({ ...prod, RELAY_ENFORCE_LIMITS: 'false' }).limits).toBeNull();
    const on = { ...prod, RELAY_ENFORCE_LIMITS: 'true' };
    expect(loadApiConfig(on).limits).toEqual({ queueTtlSeconds: 86_400, sweepMs: 15_000 });
    expect(
      loadApiConfig({ ...on, RELAY_QUEUE_TTL_SECONDS: '0', RELAY_LIMITS_SWEEP_SECONDS: '5' })
        .limits,
    ).toEqual({ queueTtlSeconds: 0, sweepMs: 5_000 });
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: 'dev', RELAY_ENFORCE_LIMITS: 'true' }).variables,
    ).toEqual(['RELAY_ENFORCE_LIMITS']);
    expect(errorFor({ ...on, RELAY_LIMITS_SWEEP_SECONDS: '0' }).variables).toEqual([
      'RELAY_LIMITS_SWEEP_SECONDS',
    ]);
    expect(errorFor({ ...on, RELAY_QUEUE_TTL_SECONDS: '-1' }).variables).toEqual([
      'RELAY_QUEUE_TTL_SECONDS',
    ]);
  });

  it('REQ-232: bulk actions are configured under production only, within their bounds', () => {
    expect(loadApiConfig({ ...BASE, RELAY_DEMO_TOKEN: 'dev' }).bulk).toBeNull();
    const prod = { ...BASE, RELAY_DEMO_TOKEN: 'dev', RELAY_PROFILE: 'production' };
    expect(loadApiConfig(prod).bulk).toEqual({ maxRuns: 1_000, ratePerSecond: 10 });
    expect(
      loadApiConfig({ ...prod, RELAY_BULK_MAX_RUNS: '50', RELAY_BULK_RATE_PER_SECOND: '1' }).bulk,
    ).toEqual({ maxRuns: 50, ratePerSecond: 1 });
    expect(errorFor({ ...prod, RELAY_BULK_MAX_RUNS: '10001' }).variables).toEqual([
      'RELAY_BULK_MAX_RUNS',
    ]);
    expect(errorFor({ ...prod, RELAY_BULK_RATE_PER_SECOND: '0' }).variables).toEqual([
      'RELAY_BULK_RATE_PER_SECOND',
    ]);
  });

  it('REQ-267: the retention job is configured only with RELAY_RETENTION, and deletes only through DATABASE_PURGE_URL', () => {
    expect(loadApiConfig({ ...BASE, RELAY_DEMO_TOKEN: 'dev' }).retention).toBeNull();
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: 'dev', RELAY_RETENTION: 'true' }).variables,
    ).toEqual(['RELAY_RETENTION']);
    const prod = { ...BASE, RELAY_DEMO_TOKEN: 'dev', RELAY_PROFILE: 'production' };
    // No fallback to DATABASE_URL: the api's own login never deletes runs (REQ-218).
    expect(loadApiConfig(prod).retention).toEqual({
      batch: 500,
      everyMs: 3_600_000,
      purgeDatabase: null,
    });
    const own = 'postgres://purge:p@db:5432/relay';
    expect(
      loadApiConfig({ ...prod, DATABASE_PURGE_URL: own, RELAY_PURGE_BATCH: '50' }).retention,
    ).toMatchObject({
      batch: 50,
      purgeDatabase: { connectionString: own, max: 2, applicationName: 'relay-purge' },
    });
    expect(loadApiConfig({ ...prod, RELAY_RETENTION: 'false' }).retention).toBeNull();
    expect(errorFor({ ...prod, RELAY_PURGE_EVERY_SECONDS: '59' }).variables).toEqual([
      'RELAY_PURGE_EVERY_SECONDS',
    ]);
    expect(errorFor({ ...prod, DATABASE_PURGE_URL: 'mysql://x/y' }).variables).toEqual([
      'DATABASE_PURGE_URL',
    ]);
  });

  it('REQ-430: preserves explicit env provenance even with rate limiting disabled', () => {
    const prod = { ...BASE, RELAY_DEMO_TOKEN: 'dev', RELAY_PROFILE: 'production' };
    const config = loadApiConfig({
      ...prod,
      RELAY_RATE_LIMITS: 'false',
      RELAY_RATE_WINDOW_SECONDS: '90',
      RELAY_RATE_API_KEY: '600',
    });
    expect(config.rateLimits).toBeNull();
    expect(config.settingsEnv).toEqual({
      profileFromEnv: true,
      windowOverride: 90,
      overrides: { api_key: 600 },
    });
    expect(loadApiConfig(prod).settingsEnv.overrides).toEqual({});
  });

  it('REQ-787: RELAY_RATE_SESSION sets the signed-in request limit, 1200 by default, and is no runtime setting', () => {
    const prod = { ...BASE, RELAY_DEMO_TOKEN: 'dev', RELAY_PROFILE: 'production' };
    expect(loadApiConfig(prod).rateLimits?.limits.session).toBe(1_200);
    const set = loadApiConfig({ ...prod, RELAY_RATE_SESSION: '30' });
    expect(set.rateLimits?.limits.session).toBe(30);
    // An operator value; it never shows up as a runtime setting a workspace could override.
    expect(set.settingsEnv.overrides).toEqual({});
    for (const bad of ['0', '1000001', 'many']) {
      expect(errorFor({ ...prod, RELAY_RATE_SESSION: bad }).variables).toEqual([
        'RELAY_RATE_SESSION',
      ]);
    }
  });

  it('REQ-729: RELAY_ACCESS_MODE fixes the install access policy; its domains are checked at load', () => {
    const prod = { ...BASE, RELAY_DEMO_TOKEN: 'dev', RELAY_PROFILE: 'production' };
    expect(loadApiConfig(prod).accessPolicy).toBeNull();
    expect(
      loadApiConfig({
        ...prod,
        RELAY_ACCESS_MODE: 'allowed_domains',
        RELAY_ACCESS_DOMAINS: ' Acme.io ,acme.dev,',
      }).accessPolicy,
    ).toEqual({
      mode: 'allowed_domains',
      domains: ['acme.io', 'acme.dev'],
      default_role: 'viewer',
    });
    for (const domains of ['', 'not a domain', 'acme.io,acme.io']) {
      expect(
        errorFor({ ...prod, RELAY_ACCESS_MODE: 'allowed_domains', RELAY_ACCESS_DOMAINS: domains })
          .variables,
      ).toEqual(['RELAY_ACCESS_DOMAINS']);
    }
    expect(errorFor({ ...prod, RELAY_ACCESS_MODE: 'everyone' }).variables).toEqual([
      'RELAY_ACCESS_MODE',
    ]);
    expect(errorFor({ ...prod, RELAY_ACCESS_DOMAINS: 'acme.io' }).variables).toEqual([
      'RELAY_ACCESS_MODE',
    ]);
  });

  it("REQ-756: RELAY_RATE_ORG sets an org's request limit where its plan sets none, 6000 by default", () => {
    const prod = { ...BASE, RELAY_DEMO_TOKEN: 'dev', RELAY_PROFILE: 'production' };
    expect(loadApiConfig(prod).rateLimits?.limits.org).toBe(6_000);
    const set = loadApiConfig({ ...prod, RELAY_RATE_ORG: '40' });
    expect(set.rateLimits?.limits.org).toBe(40);
    expect(set.settingsEnv.overrides).toEqual({});
    for (const bad of ['0', '1000001', 'lots']) {
      expect(errorFor({ ...prod, RELAY_RATE_ORG: bad }).variables).toEqual(['RELAY_RATE_ORG']);
    }
  });

  it('REQ-260: rate limits exist only with RELAY_RATE_LIMITS, on by default under production', () => {
    expect(loadApiConfig({ ...BASE, RELAY_DEMO_TOKEN: 'dev' }).rateLimits).toBeNull();
    const prod = { ...BASE, RELAY_DEMO_TOKEN: 'dev', RELAY_PROFILE: 'production' };
    expect(loadApiConfig(prod).rateLimits).toEqual({
      windowSeconds: 60,
      limits: { hook_ip: 300, hook_workflow: 600, api_key: 600, session: 1_200, org: 6_000 },
    });
    expect(
      loadApiConfig({
        ...prod,
        RELAY_RATE_WINDOW_SECONDS: '10',
        RELAY_RATE_HOOK_IP: '5',
        RELAY_RATE_HOOK_WORKFLOW: '50',
        RELAY_RATE_API_KEY: '20',
      }).rateLimits,
    ).toEqual({
      windowSeconds: 10,
      limits: { hook_ip: 5, hook_workflow: 50, api_key: 20, session: 1_200, org: 6_000 },
    });
    expect(loadApiConfig({ ...prod, RELAY_RATE_LIMITS: 'false' }).rateLimits).toBeNull();
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: 'dev', RELAY_RATE_LIMITS: 'true' }).variables,
    ).toEqual(['RELAY_RATE_LIMITS']);
    for (const name of [
      'RELAY_RATE_WINDOW_SECONDS',
      'RELAY_RATE_HOOK_IP',
      'RELAY_RATE_HOOK_WORKFLOW',
      'RELAY_RATE_API_KEY',
    ]) {
      expect(errorFor({ ...prod, [name]: '0' }).variables).toContain(name);
    }
    expect(errorFor({ ...prod, RELAY_RATE_WINDOW_SECONDS: '3601' }).variables).toEqual([
      'RELAY_RATE_WINDOW_SECONDS',
    ]);
  });

  it('REQ-265: the priority credit exists only with RELAY_PRIORITY, off by default and refused under graded', () => {
    const prod = { ...BASE, RELAY_DEMO_TOKEN: 'dev', RELAY_PROFILE: 'production' };
    expect(loadApiConfig(prod).priorityOffsetMs).toBeNull();
    const on = { ...prod, RELAY_PRIORITY: 'true' };
    expect(loadApiConfig(on).priorityOffsetMs).toBe(60_000);
    expect(loadApiConfig({ ...on, RELAY_PRIORITY_OFFSET_SECONDS: '5' }).priorityOffsetMs).toBe(
      5_000,
    );
    expect(errorFor({ ...on, RELAY_PRIORITY_OFFSET_SECONDS: '0' }).variables).toEqual([
      'RELAY_PRIORITY_OFFSET_SECONDS',
    ]);
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: 'dev', RELAY_PRIORITY: 'true' }).variables,
    ).toEqual(['RELAY_PRIORITY']);
  });

  it('REQ-261: queue admission exists only with RELAY_QUEUE_ADMISSION, on by default under production', () => {
    expect(loadApiConfig({ ...BASE, RELAY_DEMO_TOKEN: 'dev' }).maxReadyJobs).toBeNull();
    const prod = { ...BASE, RELAY_DEMO_TOKEN: 'dev', RELAY_PROFILE: 'production' };
    expect(loadApiConfig(prod).maxReadyJobs).toBe(10_000);
    expect(loadApiConfig({ ...prod, RELAY_MAX_READY_JOBS: '50' }).maxReadyJobs).toBe(50);
    expect(loadApiConfig({ ...prod, RELAY_QUEUE_ADMISSION: 'false' }).maxReadyJobs).toBeNull();
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: 'dev', RELAY_QUEUE_ADMISSION: 'true' }).variables,
    ).toEqual(['RELAY_QUEUE_ADMISSION']);
    expect(errorFor({ ...prod, RELAY_MAX_READY_JOBS: '0' }).variables).toEqual([
      'RELAY_MAX_READY_JOBS',
    ]);
  });

  it('REQ-211: session lifetimes have bounds, and the idle one may not outlast the absolute one', () => {
    expect(loadApiConfig({ ...BASE, RELAY_DEMO_TOKEN: 'dev' }).auth).toMatchObject({
      sessionIdleSeconds: 1_800,
      sessionAbsoluteSeconds: 43_200,
    });
    expect(
      errorFor({
        ...BASE,
        RELAY_DEMO_TOKEN: 'dev',
        RELAY_SESSION_IDLE_MINUTES: '1440',
        RELAY_SESSION_ABSOLUTE_HOURS: '12',
      }).variables,
    ).toEqual(['RELAY_SESSION_IDLE_MINUTES']);
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: 'dev', RELAY_SESSION_IDLE_MINUTES: '4' }).variables,
    ).toEqual(['RELAY_SESSION_IDLE_MINUTES']);
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: 'dev', RELAY_SESSION_ABSOLUTE_HOURS: '721' }).variables,
    ).toEqual(['RELAY_SESSION_ABSOLUTE_HOURS']);
  });

  it('REQ-223: the secrets store needs a KEK when on, never echoes it, and is refused under graded', () => {
    const kek = Buffer.alloc(32, 8).toString('base64');
    const PROD = { ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_PROFILE: 'production' };
    const on = loadApiConfig({ ...PROD, RELAY_SECRETS: 'true', RELAY_SECRETS_KEK: kek }).secrets;
    expect(on?.current.toString('base64')).toBe(kek);
    expect(on?.previous).toEqual([]);
    // Off, the KEK isn't required or read.
    expect(loadApiConfig({ ...PROD, RELAY_SECRETS_KEK: 'not a key' }).secrets).toBeNull();
    expect(errorFor({ ...PROD, RELAY_SECRETS: 'true' }).variables).toEqual(['RELAY_SECRETS_KEK']);
    const bad = errorFor({ ...PROD, RELAY_SECRETS: 'true', RELAY_SECRETS_KEK: 'hunter2-hunter2' });
    expect(bad.variables).toEqual(['RELAY_SECRETS_KEK']);
    expect(bad.message).not.toContain('hunter2');
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_SECRETS: 'true', RELAY_SECRETS_KEK: kek })
        .variables,
    ).toEqual(['RELAY_SECRETS']);
  });

  it('REQ-338: live simulations need the AI gateway and provider connections, and graded refuses them', () => {
    const env = {
      ...BASE,
      RELAY_DEMO_TOKEN: STRONG,
      RELAY_PROFILE: 'production',
      RELAY_SANDBOX_LIVE_AI: 'true',
    };
    expect(errorFor(env).variables).toEqual(['RELAY_AI_GATEWAY', 'RELAY_PROVIDER_CONNECTIONS']);
    const wired = {
      ...env,
      RELAY_AI_GATEWAY: 'true',
      RELAY_PROVIDER_CONNECTIONS: 'true',
      RELAY_LOCAL_LOGIN: 'true',
      AI_GATEWAY_ADMIN_URL: 'https://prism.example.com',
      AI_GATEWAY_ADMIN_TOKEN: STRONG,
    };
    expect(loadApiConfig(wired).aiGateway?.adminUrl).toBe(wired.AI_GATEWAY_ADMIN_URL);
    expect(errorFor({ ...BASE, RELAY_SANDBOX_LIVE_AI: 'true' }).variables).toEqual([
      'RELAY_SANDBOX_LIVE_AI',
    ]);
  });

  it('REQ-411: requires login and a secure or explicitly trusted local gateway admin URL', () => {
    const env = {
      ...BASE,
      RELAY_DEMO_TOKEN: STRONG,
      RELAY_PROFILE: 'production',
      RELAY_AI_GATEWAY: 'true',
      RELAY_PROVIDER_CONNECTIONS: 'true',
      AI_GATEWAY_ADMIN_URL: 'https://prism.example.com',
      AI_GATEWAY_ADMIN_TOKEN: STRONG,
    };
    expect(errorFor(env).message).toMatch(/RELAY_LOCAL_LOGIN.*RELAY_OIDC_LOGIN/);
    const local = { ...env, RELAY_LOCAL_LOGIN: 'true' };
    expect(loadApiConfig(local).aiGateway?.adminUrl).toBe(env.AI_GATEWAY_ADMIN_URL);
    const oidc = loadApiConfig({
      ...env,
      RELAY_OIDC_LOGIN: 'true',
      RELAY_OIDC_ISSUER: 'https://idp.example.com',
      RELAY_OIDC_CLIENT_ID: 'relay',
      RELAY_OIDC_CLIENT_SECRET: STRONG,
      RELAY_OIDC_REDIRECT_URL: 'https://relay.example.com/auth/oidc/callback',
    });
    expect(oidc.aiGateway?.adminUrl).toBe(env.AI_GATEWAY_ADMIN_URL);
    for (const url of ['http://localhost:8090', 'http://127.0.0.1:8090', 'http://[::1]:8090']) {
      expect(loadApiConfig({ ...local, AI_GATEWAY_ADMIN_URL: url }).aiGateway?.adminUrl).toBe(url);
    }
    const remote = { ...local, AI_GATEWAY_ADMIN_URL: 'http://prism-lite:8090' };
    expect(errorFor(remote).variables).toEqual(['AI_GATEWAY_ADMIN_URL']);
    expect(
      errorFor({ ...remote, AI_GATEWAY_TRUSTED_LOCAL_ADMIN_ORIGIN: 'http://prism-lite:8091' })
        .variables,
    ).toEqual(['AI_GATEWAY_ADMIN_URL']);
    expect(
      loadApiConfig({
        ...remote,
        AI_GATEWAY_TRUSTED_LOCAL_ADMIN_ORIGIN: remote.AI_GATEWAY_ADMIN_URL,
      }).aiGateway,
    ).toMatchObject({ trustedLocalOrigin: remote.AI_GATEWAY_ADMIN_URL });
  });

  it('REQ-423: gateway keys need provider connections and are refused under graded', () => {
    const env = {
      ...BASE,
      RELAY_DEMO_TOKEN: STRONG,
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_AI_GATEWAY: 'true',
      AI_GATEWAY_ADMIN_URL: 'https://prism.example.com',
      AI_GATEWAY_ADMIN_TOKEN: STRONG,
      RELAY_GATEWAY_KEYS: 'true',
    };
    expect(errorFor(env).variables).toEqual(['RELAY_PROVIDER_CONNECTIONS']);
    expect(() => loadApiConfig({ ...env, RELAY_PROVIDER_CONNECTIONS: 'true' })).not.toThrow();
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_GATEWAY_KEYS: 'true' }).variables,
    ).toContain('RELAY_GATEWAY_KEYS');
  });

  it('REQ-653: the add-ons need their gateway, key and models, are refused under graded, and the key reads from a file', () => {
    const env = {
      ...BASE,
      RELAY_DEMO_TOKEN: STRONG,
      RELAY_PROFILE: 'production',
      RELAY_BYOK: 'true',
    };
    expect(errorFor(env).variables).toEqual([
      'RELAY_BYOK_GATEWAY_URL',
      'RELAY_BYOK_GATEWAY_KEY',
      'RELAY_BYOK_MODELS',
    ]);
    const full = {
      ...env,
      RELAY_BYOK_GATEWAY_URL: 'http://prism:8080/v1/',
      RELAY_BYOK_GATEWAY_KEY: STRONG,
      RELAY_BYOK_MODELS:
        'openai/gpt-4o-mini, openai/gpt-4o-mini ,openrouter/meta-llama/llama-3.1-8b',
    };
    expect(loadApiConfig(full).byok).toEqual({
      gatewayUrl: 'http://prism:8080/v1',
      gatewayKey: STRONG,
      models: ['openai/gpt-4o-mini', 'openrouter/meta-llama/llama-3.1-8b'],
      callsPerHour: 20,
      concurrency: 4,
      timeoutMs: 60_000,
      maxTokens: 4_000,
    });
    expect(errorFor({ ...full, RELAY_BYOK_MODELS: 'gpt-4o-mini' }).variables).toEqual([
      'RELAY_BYOK_MODELS',
    ]);
    expect(
      errorFor({ ...full, RELAY_BYOK_GATEWAY_URL: 'http://user:pw@prism:8080/v1' }).variables,
    ).toEqual(['RELAY_BYOK_GATEWAY_URL']);
    expect(loadApiConfig({ ...full, RELAY_BYOK: 'false' }).byok).toBeNull();
    expect(errorFor({ ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_BYOK: 'true' }).variables).toContain(
      'RELAY_BYOK',
    );
  });

  it('REQ-419: validates the gateway admin transport even with provider connections off', () => {
    const env = {
      ...BASE,
      RELAY_DEMO_TOKEN: STRONG,
      RELAY_PROFILE: 'production',
      RELAY_AI_GATEWAY: 'true',
      AI_GATEWAY_ADMIN_URL: 'http://prism:8080',
      AI_GATEWAY_ADMIN_TOKEN: STRONG,
    };
    expect(errorFor(env).variables).toEqual(['AI_GATEWAY_ADMIN_URL']);
    expect(
      loadApiConfig({ ...env, AI_GATEWAY_TRUSTED_LOCAL_ADMIN_ORIGIN: 'http://prism:8080' })
        .aiGateway?.adminUrl,
    ).toBe(env.AI_GATEWAY_ADMIN_URL);
  });

  it('REQ-419: the gateway request log needs the admin URL and token when on, never echoes the token, and is refused under graded', () => {
    const PROD = { ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_PROFILE: 'production' };
    const token = 'g'.repeat(40);
    const on = loadApiConfig({
      ...PROD,
      RELAY_AI_GATEWAY: 'true',
      AI_GATEWAY_ADMIN_URL: 'http://localhost:8080',
      AI_GATEWAY_ADMIN_TOKEN: token,
    }).aiGateway;
    expect(on).toEqual({ adminUrl: 'http://localhost:8080', adminToken: token, timeoutMs: 5_000 });
    // Off, the settings aren't required or used.
    expect(loadApiConfig({ ...PROD, AI_GATEWAY_ADMIN_TOKEN: token }).aiGateway).toBeNull();
    expect(errorFor({ ...PROD, RELAY_AI_GATEWAY: 'true' }).variables).toEqual([
      'AI_GATEWAY_ADMIN_URL',
      'AI_GATEWAY_ADMIN_TOKEN',
    ]);
    const short = errorFor({
      ...PROD,
      RELAY_AI_GATEWAY: 'true',
      AI_GATEWAY_ADMIN_URL: 'http://prism:8080',
      AI_GATEWAY_ADMIN_TOKEN: 'hunter2-hunter2',
    });
    expect(short.variables).toEqual(['AI_GATEWAY_ADMIN_TOKEN']);
    expect(short.message).not.toContain('hunter2');
    // A scheme other than http(s), or one left off, is refused at startup rather than on first call.
    for (const url of [
      'prism-lite:8090',
      'file:///etc/passwd',
      'http://u:p@prism:8090',
      'http://',
      '',
    ]) {
      expect(
        errorFor({
          ...PROD,
          RELAY_AI_GATEWAY: 'true',
          AI_GATEWAY_ADMIN_URL: url,
          AI_GATEWAY_ADMIN_TOKEN: token,
        }).variables,
        url,
      ).toEqual(['AI_GATEWAY_ADMIN_URL']);
    }
    expect(
      errorFor({
        ...BASE,
        RELAY_DEMO_TOKEN: STRONG,
        RELAY_AI_GATEWAY: 'true',
        AI_GATEWAY_ADMIN_URL: 'http://prism:8080',
        AI_GATEWAY_ADMIN_TOKEN: token,
      }).variables,
    ).toEqual(['RELAY_AI_GATEWAY']);
    // Like the other api secrets (REQ-276), the token can come from a mounted file.
    const fromFile = loadApiConfig(
      {
        ...PROD,
        RELAY_AI_GATEWAY: 'true',
        AI_GATEWAY_ADMIN_URL: 'http://localhost:8080',
        AI_GATEWAY_ADMIN_TOKEN_FILE: '/run/secrets/prism-admin',
      },
      (p) => (p === '/run/secrets/prism-admin' ? `${token}\n` : ''),
    );
    expect(fromFile.aiGateway?.adminToken).toBe(token);
  });

  it('REQ-211: OIDC sign-in needs its provider settings, https or a loopback http issuer, and the callback path', () => {
    const OIDC = {
      ...BASE,
      RELAY_DEMO_TOKEN: STRONG,
      NODE_ENV: 'production',
      RELAY_PROFILE: 'production',
      RELAY_OIDC_LOGIN: 'true',
      RELAY_OIDC_ISSUER: 'https://idp.example.com/tenant',
      RELAY_OIDC_CLIENT_ID: 'relay',
      RELAY_OIDC_CLIENT_SECRET: 'not-a-real-secret',
      RELAY_OIDC_REDIRECT_URL: 'https://relay.example.com/auth/oidc/callback',
    };
    const ok = loadApiConfig(OIDC).oidc;
    expect(ok).toMatchObject({ clientId: 'relay', allowInsecure: false, timeoutMs: 10_000 });
    expect(ok?.issuer.href).toBe('https://idp.example.com/tenant');
    // Off, nothing is required and nothing is read.
    expect(loadApiConfig({ ...BASE, RELAY_DEMO_TOKEN: 'dev' }).oidc).toBeNull();
    expect(
      errorFor({
        ...BASE,
        RELAY_DEMO_TOKEN: STRONG,
        NODE_ENV: 'production',
        RELAY_PROFILE: 'production',
        RELAY_OIDC_LOGIN: 'true',
      }).variables,
    ).toEqual([
      'RELAY_OIDC_ISSUER',
      'RELAY_OIDC_CLIENT_ID',
      'RELAY_OIDC_CLIENT_SECRET',
      'RELAY_OIDC_REDIRECT_URL',
    ]);
    for (const issuer of ['http://idp.example.com', 'https://idp.example.com/?x=1']) {
      expect(errorFor({ ...OIDC, RELAY_OIDC_ISSUER: issuer }).variables, issuer).toEqual([
        'RELAY_OIDC_ISSUER',
      ]);
    }
    expect(
      loadApiConfig({ ...OIDC, RELAY_OIDC_ISSUER: 'http://127.0.0.1:9000' }).oidc?.allowInsecure,
    ).toBe(true);
    for (const redirect of [
      'https://relay.example.com/auth/callback',
      'http://relay.example.com/auth/oidc/callback',
      'https://relay.example.com/auth/oidc/callback?next=/',
    ]) {
      expect(errorFor({ ...OIDC, RELAY_OIDC_REDIRECT_URL: redirect }).variables, redirect).toEqual([
        'RELAY_OIDC_REDIRECT_URL',
      ]);
    }
    // Graded refuses the flag itself, as every v2 flag.
    expect(errorFor({ ...OIDC, RELAY_PROFILE: 'graded' }).variables).toContain('RELAY_OIDC_LOGIN');
    // The secret never reaches a message.
    expect(
      errorFor({ ...OIDC, RELAY_OIDC_ISSUER: 'ftp://x', RELAY_OIDC_CLIENT_SECRET: 'sekret-value' })
        .message,
    ).not.toContain('sekret-value');
  });

  it('REQ-737: SAML sign-in needs the IdP entry point, issuer and a certificate that parses, and the public URL', () => {
    const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({
      type: 'spki',
      format: 'pem',
    });
    const SAML = {
      ...BASE,
      RELAY_DEMO_TOKEN: STRONG,
      NODE_ENV: 'production',
      RELAY_PROFILE: 'production',
      RELAY_SAML_LOGIN: 'true',
      RELAY_SAML_ENTRY_POINT: 'https://idp.example.com/sso',
      RELAY_SAML_IDP_ISSUER: 'https://idp.example.com/metadata',
      RELAY_SAML_IDP_CERT: `${key}\n${key}`,
      RELAY_PUBLIC_URL: 'https://relay.example.com',
    };
    const ok = loadApiConfig(SAML).saml;
    expect(ok).toMatchObject({
      spEntityId: 'https://relay.example.com/auth/saml/metadata',
      mfa: 'context',
      idpCerts: [key.trim(), key.trim()],
    });
    expect(ok?.acsUrl.href).toBe('https://relay.example.com/auth/saml/acs');
    expect(ok?.mfaContexts).toContain('https://refeds.org/profile/mfa');
    expect(loadApiConfig({ ...BASE, RELAY_DEMO_TOKEN: 'dev' }).saml).toBeNull();
    expect(loadApiConfig({ ...SAML, RELAY_SAML_IDP_CERT: TEST_CERT }).saml?.idpCerts).toEqual([
      TEST_CERT,
    ]);
    expect(errorFor({ ...SAML, RELAY_PUBLIC_URL: 'http://relay.example.com' }).variables).toContain(
      'RELAY_PUBLIC_URL',
    );
    expect(
      errorFor({
        ...BASE,
        NODE_ENV: 'production',
        RELAY_PROFILE: 'production',
        RELAY_DEMO_TOKEN: STRONG,
        RELAY_SAML_LOGIN: 'true',
      }).variables,
    ).toEqual([
      'RELAY_SAML_ENTRY_POINT',
      'RELAY_SAML_IDP_ISSUER',
      'RELAY_SAML_IDP_CERT',
      'RELAY_PUBLIC_URL',
    ]);
    expect(
      errorFor({ ...SAML, RELAY_SAML_ENTRY_POINT: 'http://idp.example.com/sso' }).variables,
    ).toEqual(['RELAY_SAML_ENTRY_POINT']);
    for (const cert of [
      'not a cert',
      '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----',
    ]) {
      expect(errorFor({ ...SAML, RELAY_SAML_IDP_CERT: cert }).variables, cert).toEqual([
        'RELAY_SAML_IDP_CERT',
      ]);
    }
    expect(
      loadApiConfig({ ...SAML, RELAY_SAML_MFA: 'idp', RELAY_SAML_MFA_CONTEXTS: 'urn:a, urn:b' })
        .saml,
    ).toMatchObject({ mfa: 'idp', mfaContexts: ['urn:a', 'urn:b'] });
    expect(errorFor({ ...SAML, RELAY_SAML_MFA_CONTEXTS: ' , ' }).variables).toEqual([
      'RELAY_SAML_MFA_CONTEXTS',
    ]);
    expect(errorFor({ ...SAML, RELAY_PROFILE: 'graded' }).variables).toContain('RELAY_SAML_LOGIN');
    // SAML alone is a way in, so the demo token may be off.
    expect(
      loadApiConfig({ ...SAML, RELAY_DEMO_TOKEN: '', RELAY_DEMO_TOKEN_DISABLED: 'true' }).saml,
    ).not.toBeNull();
  });

  it('REQ-472: a provider preset supplies the issuer and checks what it needs', () => {
    const SSO = {
      ...BASE,
      RELAY_DEMO_TOKEN: STRONG,
      NODE_ENV: 'production',
      RELAY_PROFILE: 'production',
      RELAY_OIDC_LOGIN: 'true',
      RELAY_OIDC_CLIENT_ID: 'relay',
      RELAY_OIDC_CLIENT_SECRET: 'not-a-real-secret',
      RELAY_OIDC_REDIRECT_URL: 'https://relay.example.com/auth/oidc/callback',
    };
    const issuerOf = (env: Record<string, string>) =>
      loadApiConfig({ ...SSO, ...env }).oidc?.issuer.href;
    expect(issuerOf({ RELAY_OIDC_PRESET: 'google' })).toBe('https://accounts.google.com/');
    const TENANT = '72F988BF-86F1-41AF-91AB-2D7CD011DB47';
    expect(issuerOf({ RELAY_OIDC_PRESET: 'entra', RELAY_OIDC_TENANT: TENANT })).toBe(
      'https://login.microsoftonline.com/72f988bf-86f1-41af-91ab-2d7cd011db47/v2.0',
    );
    expect(
      issuerOf({
        RELAY_OIDC_PRESET: 'google',
        RELAY_OIDC_ISSUER: 'https://ACCOUNTS.google.com/',
      }),
    ).toBe('https://accounts.google.com/');
    expect(issuerOf({ RELAY_OIDC_PRESET: 'okta', RELAY_OIDC_DOMAIN: 'acme.okta.com' })).toBe(
      'https://acme.okta.com/',
    );
    expect(
      issuerOf({
        RELAY_OIDC_PRESET: 'okta',
        RELAY_OIDC_DOMAIN: 'acme.okta.com',
        RELAY_OIDC_ISSUER: 'https://acme.okta.com/oauth2/default',
      }),
    ).toBe('https://acme.okta.com/oauth2/default');
    const refused = (env: Record<string, string>) => errorFor({ ...SSO, ...env }).variables;
    for (const tenant of [
      'common',
      'organizations',
      'consumers',
      'contoso.onmicrosoft.com',
      '9188040d-6c67-4c5b-b112-36a304b66dad',
      'not a tenant',
    ])
      expect(refused({ RELAY_OIDC_PRESET: 'entra', RELAY_OIDC_TENANT: tenant }), tenant).toEqual([
        'RELAY_OIDC_TENANT',
      ]);
    expect(refused({ RELAY_OIDC_PRESET: 'okta' })).toEqual(['RELAY_OIDC_DOMAIN']);
    for (const issuer of [
      'https://evil.example/oauth2/default',
      'https://acme.okta.com.evil.example/oauth2/default',
      'https://acme.okta.com@evil.example/oauth2/default',
      'https://acme.okta.com/oauth2/../../evil',
      'https://acme.okta.com/oauth2/a/b',
      'https://acme.okta.com/other',
    ])
      expect(
        refused({
          RELAY_OIDC_PRESET: 'okta',
          RELAY_OIDC_DOMAIN: 'acme.okta.com',
          RELAY_OIDC_ISSUER: issuer,
        }),
        issuer,
      ).toEqual(['RELAY_OIDC_ISSUER']);
    expect(
      refused({ RELAY_OIDC_PRESET: 'google', RELAY_OIDC_ISSUER: 'https://idp.example.com' }),
    ).toEqual(['RELAY_OIDC_ISSUER']);
    // No preset still needs the issuer, as before.
    expect(refused({})).toEqual(['RELAY_OIDC_ISSUER']);
  });

  it('REQ-472: the Workspace domain needs Google, and group roles parse, never to owner', () => {
    const SSO = {
      ...BASE,
      RELAY_DEMO_TOKEN: STRONG,
      NODE_ENV: 'production',
      RELAY_PROFILE: 'production',
      RELAY_OIDC_LOGIN: 'true',
      RELAY_OIDC_ISSUER: 'https://idp.example.com',
      RELAY_OIDC_CLIENT_ID: 'relay',
      RELAY_OIDC_CLIENT_SECRET: 'not-a-real-secret',
      RELAY_OIDC_REDIRECT_URL: 'https://relay.example.com/auth/oidc/callback',
    };
    expect(
      loadApiConfig({
        ...SSO,
        RELAY_OIDC_ISSUER: 'https://accounts.google.com',
        RELAY_OIDC_PRESET: 'google',
        RELAY_OIDC_HOSTED_DOMAIN: 'Acme.example',
      }).oidc?.hostedDomain,
    ).toBe('acme.example');
    expect(errorFor({ ...SSO, RELAY_OIDC_HOSTED_DOMAIN: 'acme.example' }).variables).toEqual([
      'RELAY_OIDC_HOSTED_DOMAIN',
    ]);
    expect(
      errorFor({
        ...SSO,
        RELAY_OIDC_ISSUER: 'https://accounts.google.com',
        RELAY_OIDC_PRESET: 'google',
        RELAY_OIDC_HOSTED_DOMAIN: 'not a domain',
      }).variables,
    ).toEqual(['RELAY_OIDC_HOSTED_DOMAIN']);
    const mapped = loadApiConfig({
      ...SSO,
      RELAY_OIDC_GROUP_ROLES: '{"ops":"admin","finance":"approver"}',
    }).oidc;
    expect([...(mapped?.groupRoles ?? [])]).toEqual([
      ['ops', 'admin'],
      ['finance', 'approver'],
    ]);
    expect(mapped?.groupsClaim).toBe('groups');
    for (const bad of ['{"ops":"owner"}', '{}', '[]', 'nope', '{"":"viewer"}'])
      expect(errorFor({ ...SSO, RELAY_OIDC_GROUP_ROLES: bad }).variables, bad).toEqual([
        'RELAY_OIDC_GROUP_ROLES',
      ]);
    expect(
      errorFor({
        ...SSO,
        RELAY_OIDC_ISSUER: 'https://accounts.google.com',
        RELAY_OIDC_PRESET: 'google',
        RELAY_OIDC_GROUP_ROLES: '{"ops":"admin"}',
      }).variables,
    ).toEqual(['RELAY_OIDC_GROUP_ROLES']);
  });

  it('REQ-276: SSO requires MFA in the ID token unless the operator vouches for the provider, and max_age defaults to the session lifetime', () => {
    const OIDC = {
      ...BASE,
      RELAY_DEMO_TOKEN: STRONG,
      NODE_ENV: 'production',
      RELAY_PROFILE: 'production',
      RELAY_OIDC_LOGIN: 'true',
      RELAY_OIDC_ISSUER: 'https://idp.example.com/tenant',
      RELAY_OIDC_CLIENT_ID: 'relay',
      RELAY_OIDC_CLIENT_SECRET: 'not-a-real-secret',
      RELAY_OIDC_REDIRECT_URL: 'https://relay.example.com/auth/oidc/callback',
    };
    expect(loadApiConfig(OIDC).oidc).toMatchObject({ mfa: 'amr' });
    expect(loadApiConfig(OIDC).oidc?.maxAgeSeconds).toBeUndefined();
    expect(
      loadApiConfig({ ...OIDC, RELAY_OIDC_MAX_AGE_SECONDS: '' }).oidc?.maxAgeSeconds,
    ).toBeUndefined();
    expect(
      loadApiConfig({ ...OIDC, RELAY_OIDC_MFA: 'idp', RELAY_OIDC_MAX_AGE_SECONDS: '60' }).oidc,
    ).toMatchObject({ mfa: 'idp', maxAgeSeconds: 60 });
    expect(
      loadApiConfig({ ...OIDC, RELAY_OIDC_MAX_AGE_SECONDS: '2592000' }).oidc?.maxAgeSeconds,
    ).toBe(2_592_000);
    for (const bad of ['59', '2592001', 'soon']) {
      expect(errorFor({ ...OIDC, RELAY_OIDC_MAX_AGE_SECONDS: bad }).variables, bad).toEqual([
        'RELAY_OIDC_MAX_AGE_SECONDS',
      ]);
    }
    expect(errorFor({ ...OIDC, RELAY_OIDC_MFA: 'none' }).variables).toEqual(['RELAY_OIDC_MFA']);
  });
  it('REQ-269: trusted proxies are IPs or CIDR ranges, and graded refuses them', () => {
    expect(
      loadApiConfig({
        ...BASE,
        RELAY_DEMO_TOKEN: 'dev',
        RELAY_PROFILE: 'production',
        RELAY_TRUSTED_PROXIES: ' 10.0.0.0/8,127.0.0.1 , fd00::/8',
      }).http.trustedProxies,
    ).toEqual(['10.0.0.0/8', '127.0.0.1', 'fd00::/8']);
    for (const bad of [
      'proxy.local',
      '10.0.0.0/33',
      '10.0.0.1/8/1',
      '::1/129',
      '10.0.0.0/x',
      '0.0.0.0/0',
      '::/0',
    ]) {
      expect(
        errorFor({
          ...BASE,
          RELAY_DEMO_TOKEN: 'dev',
          RELAY_PROFILE: 'production',
          RELAY_TRUSTED_PROXIES: bad,
        }).variables,
        bad,
      ).toEqual(['RELAY_TRUSTED_PROXIES']);
    }
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: 'dev', RELAY_TRUSTED_PROXIES: '127.0.0.1' }).variables,
    ).toEqual(['RELAY_TRUSTED_PROXIES']);
    expect(loadApiConfig({ ...BASE, RELAY_DEMO_TOKEN: 'dev' }).http.trustedProxies).toEqual([]);
  });

  it('REQ-587: redis adapters need a redis URL, read it from a file, and are refused under graded', () => {
    const PROD = { ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_PROFILE: 'production' };
    expect(loadApiConfig(PROD).redis).toBeNull();
    expect(
      loadApiConfig({ ...PROD, RELAY_REDIS_URL: 'redis://valkey:6379' }).redis,
      'a URL alone keeps Postgres',
    ).toBeNull();
    expect(
      loadApiConfig({ ...PROD, RELAY_ADAPTERS: 'redis', RELAY_REDIS_URL: 'rediss://cache:6380' })
        .redis,
    ).toEqual({ url: 'rediss://cache:6380' });
    expect(
      loadApiConfig(
        { ...PROD, RELAY_ADAPTERS: 'redis', RELAY_REDIS_URL_FILE: '/run/secrets/redis' },
        (p) => (p === '/run/secrets/redis' ? 'redis://:pw@valkey:6379\n' : ''),
      ).redis,
    ).toEqual({ url: 'redis://:pw@valkey:6379' });
    expect(errorFor({ ...PROD, RELAY_ADAPTERS: 'redis' }).variables).toEqual(['RELAY_REDIS_URL']);
    expect(
      errorFor({ ...PROD, RELAY_ADAPTERS: 'redis', RELAY_REDIS_URL: 'http://valkey:6379' })
        .variables,
    ).toEqual(['RELAY_REDIS_URL']);
    expect(
      loadApiConfig({ ...PROD, RELAY_ADAPTERS: 'redis', RELAY_REDIS_URL: 'redis://valkey:6379/2' })
        .redis,
    ).toEqual({ url: 'redis://valkey:6379/2' });
    expect(
      errorFor({ ...PROD, RELAY_ADAPTERS: 'redis', RELAY_REDIS_URL: 'redis://valkey:6379/cache' })
        .variables,
    ).toEqual(['RELAY_REDIS_URL']);
    expect(errorFor({ ...PROD, RELAY_ADAPTERS: 'memcached' }).variables).toEqual([
      'RELAY_ADAPTERS',
    ]);
    expect(
      errorFor({
        ...BASE,
        RELAY_DEMO_TOKEN: 'dev',
        RELAY_ADAPTERS: 'redis',
        RELAY_REDIS_URL: 'redis://valkey:6379',
      }).variables,
    ).toEqual(['RELAY_ADAPTERS']);
  });

  it('REQ-070: every schema key has a line in .env.example', () => {
    const example = readFileSync(new URL('../../../../.env.example', import.meta.url), 'utf8');
    const lines = new Set(
      example
        .split('\n')
        .map((l) => /^#?\s?([A-Z][A-Z0-9_]*)=/.exec(l)?.[1])
        .filter((k): k is string => k !== undefined),
    );
    const missing = Object.keys(API_ENV_SCHEMA.shape).filter((k) => !lines.has(k));
    expect(missing).toEqual([]);
  });

  it('REQ-201: production with no RELAY_PROFILE refuses to start; with one, config carries the profile and flags', () => {
    const err = errorFor({ ...BASE, NODE_ENV: 'production', RELAY_DEMO_TOKEN: STRONG });
    expect(err.variables).toEqual(['RELAY_PROFILE']);
    // A schema problem and a profile problem come back in one message.
    const both = errorFor({
      ...BASE,
      NODE_ENV: 'production',
      RELAY_DEMO_TOKEN: STRONG,
      LOG_LEVEL: 'loud',
    });
    expect(both.variables).toEqual(['LOG_LEVEL', 'RELAY_PROFILE']);
    const c = loadApiConfig({
      ...BASE,
      NODE_ENV: 'production',
      RELAY_PROFILE: 'production',
      RELAY_DEMO_TOKEN: STRONG,
      NL_COMPILER_ENABLED: 'false',
    });
    expect(c.profile).toBe('production');
    expect(c.flags.find((f) => f.name === 'NL_COMPILER_ENABLED')).toMatchObject({
      value: false,
      source: 'env',
    });
  });

  it('REQ-201, D-271: the registry and the schema agree on each flag the api parses', () => {
    for (const value of ['true', 'false']) {
      const env = {
        ...BASE,
        RELAY_DEMO_TOKEN: STRONG,
        NL_COMPILER_ENABLED: value,
        OTEL_ENABLED: value,
        AI_MODEL: 'm',
        AI_API_KEY: 'k',
      };
      const c = loadApiConfig(env);
      const flag = (name: string) => c.flags.find((f) => f.name === name)?.value;
      expect(flag('NL_COMPILER_ENABLED')).toBe(c.nlCompilerEnabled);
      expect(flag('OTEL_ENABLED')).toBe(c.otel.enabled);
    }
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: STRONG, OTEL_ENABLED: 'yes' }).message,
    ).not.toContain('yes');
  });

  it('REQ-207: RELAY_EXT_CATALOG on under graded stops the api; production allows it', () => {
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_EXT_CATALOG: 'true' }).variables,
    ).toEqual(['RELAY_EXT_CATALOG']);
    const c = loadApiConfig({
      ...BASE,
      RELAY_DEMO_TOKEN: STRONG,
      RELAY_PROFILE: 'production',
      RELAY_EXT_CATALOG: 'true',
    });
    expect(c.flags.find((f) => f.name === 'RELAY_EXT_CATALOG')).toMatchObject({ value: true });
  });

  it('REQ-212: turning the demo token off without API keys leaves no way in, so the api refuses to start', () => {
    const prod = { ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_PROFILE: 'production' };
    const err = errorFor({ ...prod, RELAY_DEMO_TOKEN_DISABLED: 'true', RELAY_API_KEYS: 'false' });
    expect(err.variables).toEqual(['RELAY_DEMO_TOKEN_DISABLED']);
    expect(err.message).toContain(
      'needs RELAY_API_KEYS, RELAY_LOCAL_LOGIN, RELAY_OIDC_LOGIN or RELAY_SAML_LOGIN on',
    );
    expect(() => loadApiConfig({ ...prod, RELAY_DEMO_TOKEN_DISABLED: 'true' })).not.toThrow();
    // A sign-in is a way in too.
    expect(() =>
      loadApiConfig({
        ...prod,
        NODE_ENV: 'production',
        RELAY_API_KEYS: 'false',
        RELAY_LOCAL_LOGIN: 'true',
      }),
    ).not.toThrow();
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_API_KEYS: 'true' }).variables,
    ).toEqual(['RELAY_API_KEYS']);
  });

  it('REQ-276: production turns the demo token off by default and then needs no token; graded and an operator who turns it back on do', () => {
    const prod = { ...BASE, RELAY_PROFILE: 'production' };
    const c = loadApiConfig(prod);
    expect(c.flags.find((f) => f.name === 'RELAY_DEMO_TOKEN_DISABLED')).toMatchObject({
      value: true,
    });
    expect(c.auth.relayDemoToken).toBeNull();
    expect(loadApiConfig({ ...prod, RELAY_DEMO_TOKEN: '' }).auth.relayDemoToken).toBeNull();
    expect(errorFor({ ...prod, RELAY_DEMO_TOKEN_DISABLED: 'false' }).variables).toEqual([
      'RELAY_DEMO_TOKEN',
    ]);
    expect(
      loadApiConfig({ ...prod, RELAY_DEMO_TOKEN_DISABLED: 'false', RELAY_DEMO_TOKEN: STRONG }).auth
        .relayDemoToken,
    ).toBe(STRONG);
    // A token that is set is still checked, even while it is refused.
    expect(
      errorFor({ ...prod, NODE_ENV: 'production', RELAY_DEMO_TOKEN: 'short' }).variables,
    ).toEqual(['RELAY_DEMO_TOKEN']);
    expect(errorFor({ ...BASE }).variables).toEqual(['RELAY_DEMO_TOKEN']);
  });

  it('REQ-237: webhooks need the secrets store for their signing secrets and are refused under graded', () => {
    const kek = Buffer.alloc(32, 8).toString('base64');
    const PROD = { ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_PROFILE: 'production' };
    expect(errorFor({ ...PROD, RELAY_WEBHOOKS: 'true' }).variables).toEqual(['RELAY_WEBHOOKS']);
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_WEBHOOKS: 'true' }).variables,
    ).toEqual(['RELAY_WEBHOOKS']);
    const c = loadApiConfig({
      ...PROD,
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: kek,
      RELAY_WEBHOOKS: 'true',
    });
    expect(c.flags.find((f) => f.name === 'RELAY_WEBHOOKS')).toMatchObject({ value: true });
  });

  it('REQ-460: connections need the secrets store for their sealed credentials and are refused under graded', () => {
    const kek = Buffer.alloc(32, 8).toString('base64');
    const PROD = { ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_PROFILE: 'production' };
    expect(errorFor({ ...PROD, RELAY_CONNECTIONS: 'true' }).variables).toEqual([
      'RELAY_CONNECTIONS',
    ]);
    // Under graded the flag is refused even with the secrets store's settings present.
    expect(
      errorFor({
        ...BASE,
        RELAY_DEMO_TOKEN: STRONG,
        RELAY_SECRETS: 'true',
        RELAY_SECRETS_KEK: kek,
        RELAY_CONNECTIONS: 'true',
      }).variables,
    ).toContain('RELAY_CONNECTIONS');
    const c = loadApiConfig({
      ...PROD,
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: kek,
      RELAY_CONNECTIONS: 'true',
    });
    expect(c.flags.find((f) => f.name === 'RELAY_CONNECTIONS')).toMatchObject({ value: true });
  });
});

describe('slack approvals config (REQ-461)', () => {
  const kek = Buffer.alloc(32, 8).toString('base64');
  const READY = {
    ...BASE,
    RELAY_DEMO_TOKEN: STRONG,
    RELAY_PROFILE: 'production',
    RELAY_LOCAL_LOGIN: 'true',
    RELAY_SECRETS: 'true',
    RELAY_SECRETS_KEK: kek,
    RELAY_WEBHOOKS: 'true',
    RELAY_SLACK_APPROVALS: 'true',
    RELAY_SLACK_SIGNING_SECRET: 'a-slack-signing-secret',
    RELAY_PUBLIC_URL: 'https://relay.example.com/',
  };

  it('REQ-461: with every setting present the flag is on and the settings are read', () => {
    const c = loadApiConfig(READY);
    expect(c.flags.find((f) => f.name === 'RELAY_SLACK_APPROVALS')).toMatchObject({ value: true });
    expect(c.slack).toEqual({
      signingSecret: 'a-slack-signing-secret',
      publicUrl: 'https://relay.example.com',
    });
    expect(loadApiConfig({ ...READY, RELAY_SLACK_APPROVALS: 'false' }).slack).toBeNull();
  });

  it('REQ-461: the flag needs its secret, a public https URL, sign-in and outbound webhooks', () => {
    const without = (name: keyof typeof READY) =>
      errorFor(Object.fromEntries(Object.entries(READY).filter(([k]) => k !== name))).variables;
    expect(without('RELAY_SLACK_SIGNING_SECRET')).toEqual(['RELAY_SLACK_SIGNING_SECRET']);
    expect(without('RELAY_PUBLIC_URL')).toEqual(['RELAY_PUBLIC_URL']);
    expect(without('RELAY_LOCAL_LOGIN')).toEqual(['RELAY_SLACK_APPROVALS']);
    expect(without('RELAY_WEBHOOKS')).toEqual(['RELAY_SLACK_APPROVALS']);
    expect(errorFor({ ...READY, RELAY_PUBLIC_URL: 'http://relay.example.com' }).variables).toEqual([
      'RELAY_PUBLIC_URL',
    ]);
    expect(
      errorFor({ ...READY, RELAY_PUBLIC_URL: 'https://relay.example.com/?x=1' }).variables,
    ).toEqual(['RELAY_PUBLIC_URL']);
    expect(errorFor({ ...READY, RELAY_SLACK_SIGNING_SECRET: 'short' }).variables).toEqual([
      'RELAY_SLACK_SIGNING_SECRET',
    ]);
  });

  it('REQ-461: the flag is refused under graded', () => {
    expect(
      errorFor({ ...READY, RELAY_PROFILE: 'graded', RELAY_LOCAL_LOGIN: 'false' }).variables,
    ).toContain('RELAY_SLACK_APPROVALS');
  });
});

describe('stripe billing config (REQ-771)', () => {
  const READY = {
    ...BASE,
    RELAY_DEMO_TOKEN: STRONG,
    RELAY_PROFILE: 'production',
    RELAY_BILLING: 'true',
    STRIPE_WEBHOOK_SECRET: 'whsec_current_secret,whsec_previous_secret',
  };

  it('REQ-771: the flag reads every signing secret during a rotation and is null when off', () => {
    expect(loadApiConfig(READY).billing).toEqual({
      webhookSecrets: ['whsec_current_secret', 'whsec_previous_secret'],
      checkout: null,
    });
    expect(loadApiConfig({ ...READY, RELAY_BILLING: 'false' }).billing).toBeNull();
  });

  it('REQ-771: the flag needs its webhook secret and is refused under graded', () => {
    const withoutSecret = Object.fromEntries(
      Object.entries(READY).filter(([k]) => k !== 'STRIPE_WEBHOOK_SECRET'),
    );
    expect(errorFor(withoutSecret).variables).toEqual(['STRIPE_WEBHOOK_SECRET']);
    expect(errorFor({ ...READY, RELAY_PROFILE: 'graded' }).variables).toContain('RELAY_BILLING');
  });

  it('REQ-771: Checkout reads its key, the team price and returns to the console billing page', () => {
    const env = {
      ...READY,
      STRIPE_SECRET_KEY: 'k'.repeat(32),
      STRIPE_TEAM_PRICE_ID: 'price_Team123',
      RELAY_PUBLIC_URL: 'https://relay.example.com/',
    };
    expect(loadApiConfig(env).billing?.checkout).toEqual({
      secretKey: 'k'.repeat(32),
      teamPriceId: 'price_Team123',
      teamYearlyPriceId: null,
      returnUrl: 'https://relay.example.com/console/#/billing',
    });
    const without = (name: keyof typeof env) =>
      errorFor(Object.fromEntries(Object.entries(env).filter(([k]) => k !== name))).variables;
    expect(without('STRIPE_TEAM_PRICE_ID')).toEqual(['STRIPE_TEAM_PRICE_ID']);
    expect(without('STRIPE_SECRET_KEY')).toEqual(['STRIPE_SECRET_KEY']);
    expect(without('RELAY_PUBLIC_URL')).toEqual(['RELAY_PUBLIC_URL']);
    expect(errorFor({ ...env, STRIPE_TEAM_PRICE_ID: 'prod_x' }).variables).toEqual([
      'STRIPE_TEAM_PRICE_ID',
    ]);
  });

  it('REQ-771: a yearly price is offered only beside the monthly one, and must differ from it', () => {
    const env = {
      ...READY,
      STRIPE_SECRET_KEY: 'k'.repeat(32),
      STRIPE_TEAM_PRICE_ID: 'price_Team123',
      STRIPE_TEAM_YEARLY_PRICE_ID: 'price_TeamYear1',
      RELAY_PUBLIC_URL: 'https://relay.example.com',
    };
    expect(loadApiConfig(env).billing?.checkout?.teamYearlyPriceId).toBe('price_TeamYear1');
    const alone = Object.fromEntries(
      Object.entries(env).filter(
        ([k]) => k !== 'STRIPE_TEAM_PRICE_ID' && k !== 'STRIPE_SECRET_KEY',
      ),
    );
    expect(errorFor(alone).variables).toEqual(['STRIPE_TEAM_YEARLY_PRICE_ID']);
    expect(errorFor({ ...env, STRIPE_TEAM_YEARLY_PRICE_ID: 'price_Team123' }).variables).toEqual([
      'STRIPE_TEAM_YEARLY_PRICE_ID',
    ]);
    expect(errorFor({ ...env, STRIPE_TEAM_YEARLY_PRICE_ID: 'prod_x' }).variables).toEqual([
      'STRIPE_TEAM_YEARLY_PRICE_ID',
    ]);
  });

  it('REQ-772: meter events need usage metering and the key, and are read as a map', () => {
    const env = {
      ...READY,
      RELAY_USAGE_METERING: 'true',
      STRIPE_SECRET_KEY: 'k'.repeat(32),
      STRIPE_TEAM_PRICE_ID: 'price_Team123',
      RELAY_PUBLIC_URL: 'https://relay.example.com',
      STRIPE_METER_EVENTS: 'runs=relay_runs,ai_spend_micros=relay_ai_spend',
    };
    expect(loadApiConfig(env).usageMetering?.meters).toEqual({
      secretKey: 'k'.repeat(32),
      events: { runs: 'relay_runs', ai_spend_micros: 'relay_ai_spend' },
    });
    const unmetered = Object.fromEntries(
      Object.entries(env).filter(([k]) => k !== 'STRIPE_METER_EVENTS'),
    );
    expect(loadApiConfig(unmetered).usageMetering?.meters).toBeNull();
    expect(errorFor({ ...env, RELAY_USAGE_METERING: 'false' }).variables).toEqual([
      'STRIPE_METER_EVENTS',
    ]);
    expect(errorFor({ ...env, STRIPE_METER_EVENTS: 'seats=relay_seats' }).variables).toEqual([
      'STRIPE_METER_EVENTS',
    ]);
    expect(errorFor({ ...env, STRIPE_METER_EVENTS: 'runs=a,runs=b' }).variables).toEqual([
      'STRIPE_METER_EVENTS',
    ]);
    const keyless = Object.fromEntries(
      Object.entries(env).filter(
        ([k]) => k !== 'STRIPE_SECRET_KEY' && k !== 'STRIPE_TEAM_PRICE_ID',
      ),
    );
    expect(errorFor(keyless).variables).toEqual(['STRIPE_METER_EVENTS']);
    expect(errorFor({ ...env, RELAY_BILLING: 'false' }).variables).toContain('STRIPE_METER_EVENTS');
  });
});

describe('email approval links config (REQ-464)', () => {
  const READY = {
    ...BASE,
    RELAY_DEMO_TOKEN: STRONG,
    RELAY_PROFILE: 'production',
    RELAY_LOCAL_LOGIN: 'true',
    RELAY_EMAIL_APPROVALS: 'true',
    RELAY_APPROVAL_LINK_SECRET: 'x'.repeat(32),
  };

  it('REQ-464: the flag reads its link secret, needs one of 32 characters or more, and needs sign-in', () => {
    expect(loadApiConfig(READY).emailApprovals).toEqual({ linkSecret: 'x'.repeat(32) });
    expect(loadApiConfig({ ...READY, RELAY_EMAIL_APPROVALS: 'false' }).emailApprovals).toBeNull();
    const without = (name: keyof typeof READY) =>
      errorFor(Object.fromEntries(Object.entries(READY).filter(([k]) => k !== name))).variables;
    expect(without('RELAY_APPROVAL_LINK_SECRET')).toEqual(['RELAY_APPROVAL_LINK_SECRET']);
    expect(without('RELAY_LOCAL_LOGIN')).toEqual(['RELAY_EMAIL_APPROVALS']);
    expect(errorFor({ ...READY, RELAY_APPROVAL_LINK_SECRET: 'short' }).variables).toEqual([
      'RELAY_APPROVAL_LINK_SECRET',
    ]);
    expect(
      errorFor({ ...READY, RELAY_PROFILE: 'graded', RELAY_LOCAL_LOGIN: 'false' }).variables,
    ).toContain('RELAY_EMAIL_APPROVALS');
  });
});

describe('demo account config (REQ-652)', () => {
  const READY = {
    ...BASE,
    RELAY_DEMO_TOKEN: STRONG,
    RELAY_PROFILE: 'production',
    RELAY_LOCAL_LOGIN: 'true',
    RELAY_DEMO_ACCOUNT: 'true',
    RELAY_DEMO_ACCOUNT_EMAIL: 'Grader@Example.com',
  };

  it('REQ-652: the flag reads the email lowercased, needs one and needs local login; off, there is none', () => {
    expect(loadApiConfig(READY).demoAccountEmail).toBe('grader@example.com');
    expect(loadApiConfig({ ...READY, RELAY_DEMO_ACCOUNT: 'false' }).demoAccountEmail).toBeNull();
    const without = (name: keyof typeof READY) =>
      errorFor(Object.fromEntries(Object.entries(READY).filter(([k]) => k !== name))).variables;
    expect(without('RELAY_DEMO_ACCOUNT_EMAIL')).toEqual(['RELAY_DEMO_ACCOUNT_EMAIL']);
    expect(without('RELAY_LOCAL_LOGIN')).toEqual(['RELAY_DEMO_ACCOUNT']);
    expect(errorFor({ ...READY, RELAY_DEMO_ACCOUNT_EMAIL: 'not an email' }).variables).toEqual([
      'RELAY_DEMO_ACCOUNT_EMAIL',
    ]);
    expect(
      errorFor({ ...READY, RELAY_PROFILE: 'graded', RELAY_LOCAL_LOGIN: 'false' }).variables,
    ).toContain('RELAY_DEMO_ACCOUNT');
  });
});

describe('knowledge base embeddings config (REQ-475)', () => {
  const READY = {
    ...BASE,
    RELAY_DEMO_TOKEN: STRONG,
    RELAY_PROFILE: 'production',
    RELAY_KNOWLEDGE_BASE: 'true',
  };
  const OPENAI = {
    ...READY,
    EMBEDDINGS_PROVIDER: 'openai',
    EMBEDDINGS_BASE_URL: 'https://embeddings.example.com/v1',
    EMBEDDINGS_MODEL: 'text-embedding-3-small',
    EMBEDDINGS_API_KEY: 'placeholder-key',
  };

  it('REQ-475: the flag reads the mock embedder by default, and nothing while it is off', () => {
    expect(loadApiConfig(READY).embeddings).toMatchObject({
      EMBEDDINGS_PROVIDER: 'mock',
      EMBEDDINGS_SEND_DIMENSIONS: true,
      EMBEDDINGS_TIMEOUT_MS: 30_000,
    });
    expect(loadApiConfig({ ...READY, RELAY_KNOWLEDGE_BASE: 'false' }).embeddings).toBeNull();
    // Off, stray embedding variables are not checked.
    expect(
      loadApiConfig({ ...READY, RELAY_KNOWLEDGE_BASE: 'false', EMBEDDINGS_MODEL: 'm' }).embeddings,
    ).toBeNull();
    // Off, malformed values are inert too, so a stale .env line can't stop the api starting.
    expect(
      loadApiConfig({
        ...READY,
        RELAY_KNOWLEDGE_BASE: 'false',
        EMBEDDINGS_PROVIDER: 'nope',
        EMBEDDINGS_TIMEOUT_MS: 'ten',
        EMBEDDINGS_SEND_DIMENSIONS: 'maybe',
        EMBEDDINGS_BASE_URL: 'not a url',
      }).embeddings,
    ).toBeNull();
  });

  it('REQ-475: openai needs its base URL, model and key; mock refuses them; graded refuses the flag', () => {
    expect(
      loadApiConfig({ ...OPENAI, EMBEDDINGS_SEND_DIMENSIONS: 'false' }).embeddings,
    ).toMatchObject({
      EMBEDDINGS_PROVIDER: 'openai',
      EMBEDDINGS_MODEL: 'text-embedding-3-small',
      EMBEDDINGS_SEND_DIMENSIONS: false,
    });
    const without = (name: keyof typeof OPENAI) =>
      errorFor(Object.fromEntries(Object.entries(OPENAI).filter(([k]) => k !== name))).variables;
    expect(without('EMBEDDINGS_API_KEY')).toEqual(['EMBEDDINGS_API_KEY']);
    expect(without('EMBEDDINGS_MODEL')).toEqual(['EMBEDDINGS_MODEL']);
    expect(without('EMBEDDINGS_BASE_URL')).toEqual(['EMBEDDINGS_BASE_URL']);
    expect(errorFor({ ...READY, EMBEDDINGS_MODEL: 'm' }).variables).toEqual(['EMBEDDINGS_MODEL']);
    expect(errorFor({ ...OPENAI, EMBEDDINGS_TIMEOUT_MS: '10' }).variables).toEqual([
      'EMBEDDINGS_TIMEOUT_MS',
    ]);
    // The key travels in a header, so plain http is refused.
    expect(
      errorFor({ ...OPENAI, EMBEDDINGS_BASE_URL: 'http://embeddings.example.com/v1' }).variables,
    ).toEqual(['EMBEDDINGS_BASE_URL']);
    expect(errorFor({ ...READY, RELAY_PROFILE: 'graded' }).variables).toContain(
      'RELAY_KNOWLEDGE_BASE',
    );
  });
});

describe('teams approvals config (REQ-462)', () => {
  const kek = Buffer.alloc(32, 8).toString('base64');
  const APP = '0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0';
  const TENANT = '11111111-2222-3333-4444-555555555555';
  const READY = {
    ...BASE,
    RELAY_DEMO_TOKEN: STRONG,
    RELAY_PROFILE: 'production',
    RELAY_LOCAL_LOGIN: 'true',
    RELAY_SECRETS: 'true',
    RELAY_SECRETS_KEK: kek,
    RELAY_WEBHOOKS: 'true',
    RELAY_TEAMS_APPROVALS: 'true',
    RELAY_TEAMS_APP_ID: APP,
    RELAY_TEAMS_APP_PASSWORD: 'a-teams-app-client-secret',
    RELAY_TEAMS_TENANT_ID: TENANT,
    RELAY_PUBLIC_URL: 'https://relay.example.com/',
  };

  it('REQ-462: with every setting present the flag is on and the settings are read, ids lower-cased', () => {
    const c = loadApiConfig(READY);
    expect(c.flags.find((f) => f.name === 'RELAY_TEAMS_APPROVALS')).toMatchObject({ value: true });
    expect(c.teams).toEqual({
      appId: APP.toLowerCase(),
      appPassword: 'a-teams-app-client-secret',
      tenantId: TENANT,
      publicUrl: 'https://relay.example.com',
    });
    expect(loadApiConfig({ ...READY, RELAY_TEAMS_APPROVALS: 'false' }).teams).toBeNull();
    // The password can come from a file, like the api's other secrets.
    const rest = Object.fromEntries(
      Object.entries(READY).filter(([k]) => k !== 'RELAY_TEAMS_APP_PASSWORD'),
    );
    expect(
      loadApiConfig(
        { ...rest, RELAY_TEAMS_APP_PASSWORD_FILE: '/run/secrets/teams' },
        () => 'from-a-file-secret-value\n',
      ).teams?.appPassword,
    ).toBe('from-a-file-secret-value');
  });

  it('REQ-462: the flag needs the app id, password, tenant, a public https URL, sign-in and outbound webhooks', () => {
    const without = (name: keyof typeof READY) =>
      errorFor(Object.fromEntries(Object.entries(READY).filter(([k]) => k !== name))).variables;
    expect(without('RELAY_TEAMS_APP_ID')).toEqual(['RELAY_TEAMS_APP_ID']);
    expect(without('RELAY_TEAMS_APP_PASSWORD')).toEqual(['RELAY_TEAMS_APP_PASSWORD']);
    expect(without('RELAY_TEAMS_TENANT_ID')).toEqual(['RELAY_TEAMS_TENANT_ID']);
    expect(without('RELAY_PUBLIC_URL')).toEqual(['RELAY_PUBLIC_URL']);
    expect(without('RELAY_LOCAL_LOGIN')).toEqual(['RELAY_TEAMS_APPROVALS']);
    expect(without('RELAY_WEBHOOKS')).toEqual(['RELAY_TEAMS_APPROVALS']);
    expect(errorFor({ ...READY, RELAY_PUBLIC_URL: 'http://relay.example.com' }).variables).toEqual([
      'RELAY_PUBLIC_URL',
    ]);
    expect(errorFor({ ...READY, RELAY_TEAMS_TENANT_ID: 'common' }).variables).toEqual([
      'RELAY_TEAMS_TENANT_ID',
    ]);
    expect(errorFor({ ...READY, RELAY_TEAMS_APP_PASSWORD: 'short' }).variables).toEqual([
      'RELAY_TEAMS_APP_PASSWORD',
    ]);
  });

  it('REQ-462: with Slack approvals on too, a bad public URL is named once', () => {
    const both = {
      ...READY,
      RELAY_SLACK_APPROVALS: 'true',
      RELAY_SLACK_SIGNING_SECRET: 'a-slack-signing-secret',
      RELAY_PUBLIC_URL: 'http://relay.example.com',
    };
    expect(errorFor(both).variables).toEqual(['RELAY_PUBLIC_URL']);
  });

  it('REQ-462: the flag is refused under graded', () => {
    expect(
      errorFor({ ...READY, RELAY_PROFILE: 'graded', RELAY_LOCAL_LOGIN: 'false' }).variables,
    ).toContain('RELAY_TEAMS_APPROVALS');
  });
});

describe('OAuth2 consent public URL (REQ-466 part two)', () => {
  const READY = {
    ...BASE,
    RELAY_DEMO_TOKEN: STRONG,
    RELAY_PROFILE: 'production',
    RELAY_SECRETS: 'true',
    RELAY_SECRETS_KEK: Buffer.alloc(32, 8).toString('base64'),
    RELAY_CONNECTIONS: 'true',
  };

  it('REQ-466: with connections on, a public URL is read without its trailing slash, and an unusable one stops the api', () => {
    expect(
      loadApiConfig({ ...READY, RELAY_PUBLIC_URL: 'https://relay.example.com/' }).publicUrl,
    ).toBe('https://relay.example.com');
    expect(loadApiConfig(READY).publicUrl).toBeNull();
    for (const bad of ['http://relay.example.com', 'https://relay.example.com/?x=1']) {
      expect(errorFor({ ...READY, RELAY_PUBLIC_URL: bad }).variables, bad).toEqual([
        'RELAY_PUBLIC_URL',
      ]);
    }
  });
});

describe('api secrets from files (REQ-276)', () => {
  it('REQ-276: the demo token, the OIDC client secret and the model key can each come from a file', () => {
    const files: Record<string, string> = {
      '/run/secrets/token': `${STRONG}\n`,
      '/run/secrets/oidc': 'oidc-secret\n',
      '/run/secrets/ai': 'ai-key',
    };
    const read = (p: string): string => files[p] ?? '';
    const c = loadApiConfig(
      {
        ...BASE,
        NODE_ENV: 'production',
        RELAY_PROFILE: 'production',
        RELAY_DEMO_TOKEN_DISABLED: 'false',
        RELAY_DEMO_TOKEN_FILE: '/run/secrets/token',
        RELAY_OIDC_LOGIN: 'true',
        RELAY_OIDC_ISSUER: 'https://idp.example.com',
        RELAY_OIDC_CLIENT_ID: 'relay',
        RELAY_OIDC_CLIENT_SECRET_FILE: '/run/secrets/oidc',
        RELAY_OIDC_REDIRECT_URL: 'https://relay.example.com/auth/oidc/callback',
        NL_COMPILER_ENABLED: 'true',
        AI_MODEL: 'm',
        AI_API_KEY_FILE: '/run/secrets/ai',
      },
      read,
    );
    expect(c.auth.relayDemoToken).toBe(STRONG);
    expect(c.oidc?.clientSecret).toBe('oidc-secret');
    expect(c.compilerAi?.mode === 'direct' && c.compilerAi.apiKey).toBe('ai-key');
    let err: unknown;
    try {
      loadApiConfig(
        { ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_DEMO_TOKEN_FILE: '/run/secrets/token' },
        read,
      );
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ConfigError);
    expect(err instanceof ConfigError ? err.variables : []).toEqual(['RELAY_DEMO_TOKEN']);
    expect(String(err)).not.toContain(STRONG);
  });
});

describe('api OTLP export config (REQ-274)', () => {
  it('REQ-274: carries the export headers, timeout and sampler to tracing', () => {
    const c = loadApiConfig({
      ...BASE,
      RELAY_DEMO_TOKEN: STRONG,
      OTEL_EXPORTER_OTLP_HEADERS: 'x-honeycomb-team=k_throwaway',
      OTEL_TRACES_SAMPLER: 'parentbased_traceidratio',
      OTEL_TRACES_SAMPLER_ARG: '0.1',
    });
    expect(c.otel.export).toEqual({
      endpoint: 'http://localhost:4318',
      preset: null,
      headers: { 'x-honeycomb-team': 'k_throwaway' },
      timeoutMs: null,
      sampler: 'parentbased_traceidratio',
      samplerArg: 0.1,
    });
  });

  it('REQ-474: a preset sets the endpoint and auth header tracing uses', () => {
    const c = loadApiConfig({
      ...BASE,
      RELAY_DEMO_TOKEN: STRONG,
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
      RELAY_DEMO_TOKEN: STRONG,
      RELAY_OTLP_PRESET: 'grafana',
      RELAY_OTLP_PRESET_KEY: 'k_throwaway',
      RELAY_OTLP_PRESET_INSTANCE: '42',
    });
    expect(err.variables).toEqual(['RELAY_OTLP_PRESET_ENDPOINT']);
    expect(err.message).not.toContain('k_throwaway');
  });

  it('REQ-474: Sentry is off by default and on with a DSN, the environment defaulting to the profile', () => {
    expect(loadApiConfig({ ...BASE, RELAY_DEMO_TOKEN: STRONG }).errors).toBeNull();
    const dsn = 'https://k_throwaway@o1.ingest.sentry.io/42';
    const c = loadApiConfig({ ...BASE, RELAY_DEMO_TOKEN: STRONG, SENTRY_DSN: dsn });
    expect(c.errors).toEqual({ dsn, environment: c.profile });
    const err = errorFor({
      ...BASE,
      RELAY_DEMO_TOKEN: STRONG,
      SENTRY_DSN: 'https://o1.ingest.sentry.io/k_throwaway',
    });
    expect(err.variables).toEqual(['SENTRY_DSN']);
    expect(err.message).not.toContain('k_throwaway');
  });

  it('REQ-474: System health learns whether traces and errors are on, never the key or DSN', () => {
    expect(loadApiConfig({ ...BASE, RELAY_DEMO_TOKEN: STRONG }).telemetry).toEqual({
      tracing: false,
      otlpPreset: null,
      errorReporting: false,
      errorEnvironment: null,
    });
    const c = loadApiConfig({
      ...BASE,
      RELAY_DEMO_TOKEN: STRONG,
      OTEL_ENABLED: 'true',
      RELAY_OTLP_PRESET: 'datadog',
      RELAY_OTLP_PRESET_KEY: 'k_throwaway',
      SENTRY_DSN: 'https://k_throwaway@o1.ingest.sentry.io/42',
    });
    expect(c.telemetry).toEqual({
      tracing: true,
      otlpPreset: 'datadog',
      errorReporting: true,
      errorEnvironment: c.profile,
    });
    expect(JSON.stringify(c.telemetry)).not.toContain('k_throwaway');
  });

  it('REQ-274: a bad export variable stops the boot, naming it and never quoting the value', () => {
    const err = errorFor({
      ...BASE,
      RELAY_DEMO_TOKEN: STRONG,
      OTEL_EXPORTER_OTLP_HEADERS: 'x-api-key=k_throwaway,broken',
      OTEL_TRACES_SAMPLER_ARG: '0.5',
    });
    expect(err.variables).toEqual(['OTEL_EXPORTER_OTLP_HEADERS']);
    expect(err.message).not.toContain('k_throwaway');
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: STRONG, OTEL_TRACES_SAMPLER_ARG: '0.5' }).variables,
    ).toEqual(['OTEL_TRACES_SAMPLER_ARG']);
  });
});

it('REQ-436: explicit production security overrides use registry values', () => {
  const env = { ...BASE, RELAY_PROFILE: 'production', RELAY_DEMO_TOKEN: STRONG };
  expect(loadApiConfig(env).settingsEnv.overrides).toEqual({});
  expect(
    loadApiConfig({
      ...env,
      RELAY_SESSION_IDLE_MINUTES: '5',
      RELAY_SESSION_ABSOLUTE_HOURS: '2',
      RELAY_REQUIRE_TOTP_FOR_ADMINS: '1',
    }).settingsEnv.overrides,
  ).toEqual({
    session_idle_minutes: 5,
    session_absolute_hours: 2,
    require_totp_for_admins: 1,
  });
  expect(errorFor({ ...env, RELAY_REQUIRE_TOTP_FOR_ADMINS: '2' }).variables).toEqual([
    'RELAY_REQUIRE_TOTP_FOR_ADMINS',
  ]);
  expect(
    loadApiConfig({ ...env, RELAY_PROFILE: 'graded', RELAY_REQUIRE_TOTP_FOR_ADMINS: '1' })
      .settingsEnv.overrides,
  ).toEqual({});
});

it('REQ-436: production allows an idle override whose absolute limit comes from workspace settings', () => {
  const env = { ...BASE, RELAY_PROFILE: 'production', RELAY_SESSION_IDLE_MINUTES: '1080' };
  expect(loadApiConfig(env).settingsEnv.overrides).toEqual({ session_idle_minutes: 1080 });
  expect(errorFor({ ...env, RELAY_SESSION_ABSOLUTE_HOURS: '12' }).variables).toEqual([
    'RELAY_SESSION_IDLE_MINUTES',
  ]);
});

describe('REQ-433: what System health says about the instance', () => {
  const kek = Buffer.alloc(32, 8).toString('base64');
  const PROD = { ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_PROFILE: 'production' };

  it('REQ-433: RELAY_VERSION is optional and checked; the KEK source is named, never the key', () => {
    expect(loadApiConfig(PROD).instance).toEqual({
      version: null,
      secretsKek: 'off',
      previousKeks: 0,
    });
    expect(loadApiConfig({ ...PROD, RELAY_VERSION: 'v2.0.0-rc.1+abc' }).instance.version).toBe(
      'v2.0.0-rc.1+abc',
    );
    for (const bad of ['', '-x', 'a b', 'x'.repeat(65), '<script>'])
      expect(errorFor({ ...PROD, RELAY_VERSION: bad }).variables).toEqual(['RELAY_VERSION']);
    const env = loadApiConfig({
      ...PROD,
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: kek,
      RELAY_SECRETS_KEK_PREVIOUS: Buffer.alloc(32, 9).toString('base64'),
    }).instance;
    expect(env).toEqual({ version: null, secretsKek: 'env', previousKeks: 1 });
    expect(JSON.stringify(env)).not.toContain(kek);
    const dir = mkdtempSync(join(tmpdir(), 'relay-kek-'));
    const file = join(dir, 'kek');
    writeFileSync(file, kek);
    try {
      expect(
        loadApiConfig({ ...PROD, RELAY_SECRETS: 'true', RELAY_SECRETS_KEK_FILE: file }).instance
          .secretsKek,
      ).toBe('file');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('REQ-417: AI budgets need the cost ledger for their spend and are refused under graded', () => {
    const PROD = { ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_PROFILE: 'production' };
    expect(errorFor({ ...PROD, RELAY_AI_BUDGETS: 'true' }).variables).toEqual(['RELAY_AI_BUDGETS']);
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_AI_BUDGETS: 'true' }).variables,
    ).toContain('RELAY_AI_BUDGETS');
    const c = loadApiConfig({ ...PROD, RELAY_COST_LEDGER: 'true', RELAY_AI_BUDGETS: 'true' });
    expect(c.flags.find((f) => f.name === 'RELAY_AI_BUDGETS')).toMatchObject({ value: true });
  });
  it('REQ-266: throttle keys need concurrency keys and are refused under graded', () => {
    const PROD = { ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_PROFILE: 'production' };
    expect(errorFor({ ...PROD, RELAY_THROTTLE_KEYS: 'true' }).variables).toEqual([
      'RELAY_THROTTLE_KEYS',
    ]);
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_THROTTLE_KEYS: 'true' }).variables,
    ).toContain('RELAY_THROTTLE_KEYS');
    const c = loadApiConfig({
      ...PROD,
      RELAY_CONCURRENCY_KEYS: 'true',
      RELAY_THROTTLE_KEYS: 'true',
    });
    expect(c.flags.find((f) => f.name === 'RELAY_THROTTLE_KEYS')).toMatchObject({ value: true });
  });

  it('REQ-598: spend anomaly flags need the cost ledger and are refused under graded', () => {
    const PROD = { ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_PROFILE: 'production' };
    expect(errorFor({ ...PROD, RELAY_SPEND_ANOMALIES: 'true' }).variables).toEqual([
      'RELAY_SPEND_ANOMALIES',
    ]);
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_SPEND_ANOMALIES: 'true' }).variables,
    ).toContain('RELAY_SPEND_ANOMALIES');
    const c = loadApiConfig({ ...PROD, RELAY_COST_LEDGER: 'true', RELAY_SPEND_ANOMALIES: 'true' });
    expect(c.flags.find((f) => f.name === 'RELAY_SPEND_ANOMALIES')).toMatchObject({ value: true });
  });
  it('REQ-599: AI insights need the cost ledger and are refused under graded', () => {
    const PROD = { ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_PROFILE: 'production' };
    expect(errorFor({ ...PROD, RELAY_AI_INSIGHTS: 'true' }).variables).toEqual([
      'RELAY_AI_INSIGHTS',
    ]);
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_AI_INSIGHTS: 'true' }).variables,
    ).toContain('RELAY_AI_INSIGHTS');
    const c = loadApiConfig({ ...PROD, RELAY_COST_LEDGER: 'true', RELAY_AI_INSIGHTS: 'true' });
    expect(c.flags.find((f) => f.name === 'RELAY_AI_INSIGHTS')).toMatchObject({ value: true });
  });
  it('REQ-599: insight wording needs insights, the gateway, provider connections and secrets', () => {
    const PROD = { ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_PROFILE: 'production' };
    const missing = errorFor({ ...PROD, RELAY_AI_INSIGHTS_WORDING: 'true' });
    expect(missing.variables).toContain('RELAY_AI_INSIGHTS_WORDING');
    for (const needed of [
      'RELAY_AI_INSIGHTS',
      'RELAY_AI_GATEWAY',
      'RELAY_PROVIDER_CONNECTIONS',
      'RELAY_SECRETS',
    ])
      expect(missing.message).toContain(`needs ${needed}=true`);
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_AI_INSIGHTS_WORDING: 'true' }).variables,
    ).toContain('RELAY_AI_INSIGHTS_WORDING');
    const c = loadApiConfig({
      ...PROD,
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_COST_LEDGER: 'true',
      RELAY_AI_INSIGHTS: 'true',
      RELAY_AI_INSIGHTS_WORDING: 'true',
      RELAY_AI_GATEWAY: 'true',
      RELAY_PROVIDER_CONNECTIONS: 'true',
      AI_GATEWAY_ADMIN_URL: 'https://prism.example.com',
      AI_GATEWAY_ADMIN_TOKEN: STRONG,
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: Buffer.alloc(32, 3).toString('base64'),
    });
    expect(c.flags.find((f) => f.name === 'RELAY_AI_INSIGHTS_WORDING')).toMatchObject({
      value: true,
    });
  });
  it('REQ-470: the MCP client needs connections for its servers and is refused under graded', () => {
    const PROD = { ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_PROFILE: 'production' };
    expect(errorFor({ ...PROD, RELAY_MCP_CLIENT: 'true' }).variables).toEqual(['RELAY_MCP_CLIENT']);
    expect(
      // Connections on too, so only graded's own refusal can name the MCP flag.
      errorFor({
        ...BASE,
        RELAY_DEMO_TOKEN: STRONG,
        RELAY_CONNECTIONS: 'true',
        RELAY_MCP_CLIENT: 'true',
      }).variables,
    ).toContain('RELAY_MCP_CLIENT');
    const c = loadApiConfig({
      ...PROD,
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: Buffer.alloc(32, 1).toString('base64'),
      RELAY_CONNECTIONS: 'true',
      RELAY_MCP_CLIENT: 'true',
    });
    expect(c.flags.find((f) => f.name === 'RELAY_MCP_CLIENT')).toMatchObject({ value: true });
  });
  it('REQ-486: the trial sweep gets the purge login with retention on or off, and says when it has none', () => {
    const PROD = { ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_PROFILE: 'production' };
    const PURGE = 'postgres://relay_purge_login:pw@db:5432/relay';
    const on = { ...PROD, RELAY_HOSTED_DEMO: 'true' };
    for (const retention of ['true', 'false']) {
      const c = loadApiConfig({ ...on, RELAY_RETENTION: retention, DATABASE_PURGE_URL: PURGE });
      expect(purgeDatabaseOf(c)?.connectionString, retention).toBe(PURGE);
      expect(demoSweepProblem(c), retention).toBeNull();
      const none = loadApiConfig({ ...on, RELAY_RETENTION: retention });
      expect(purgeDatabaseOf(none), retention).toBeNull();
      expect(demoSweepProblem(none), retention).toMatch(/DATABASE_PURGE_URL is not set/);
    }
    // With the trial off there is nothing to say, and no pool without retention.
    const off = loadApiConfig({ ...PROD, RELAY_RETENTION: 'false', DATABASE_PURGE_URL: PURGE });
    expect(demoSweepProblem(off)).toBeNull();
    expect(purgeDatabaseOf(off)).toBeNull();
  });
  it('REQ-486: the hosted trial is off by default, refused under graded, and reads its limits only when on', () => {
    const PROD = { ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_PROFILE: 'production' };
    expect(loadApiConfig(PROD).demo).toBeNull();
    expect(loadApiConfig({ ...BASE, RELAY_DEMO_TOKEN: STRONG }).demo).toBeNull();
    expect(
      errorFor({ ...BASE, RELAY_DEMO_TOKEN: STRONG, RELAY_HOSTED_DEMO: 'true' }).variables,
    ).toContain('RELAY_HOSTED_DEMO');
    expect(loadApiConfig({ ...PROD, RELAY_HOSTED_DEMO: 'true' }).demo).toEqual({
      workflowIds: ['wf_support_triage', 'wf_expense_approval', 'wf_slow_fulfillment'],
      startsPerHour: 20,
      activeRuns: 50,
      visitorsPerAddressHour: 10,
      visitorSeconds: 86_400,
      sweepMs: 300_000,
      purgeDatabase: null,
    });
    expect(
      loadApiConfig({
        ...PROD,
        RELAY_HOSTED_DEMO: 'true',
        RELAY_DEMO_WORKFLOWS: ' wf_a, wf_b,,wf_a ',
        RELAY_DEMO_STARTS_PER_HOUR: '3',
        RELAY_DEMO_ACTIVE_RUNS: '7',
        RELAY_DEMO_VISITORS_PER_HOUR: '2',
        RELAY_DEMO_VISITOR_HOURS: '1',
        RELAY_DEMO_SWEEP_SECONDS: '60',
      }).demo,
    ).toEqual({
      workflowIds: ['wf_a', 'wf_b'],
      startsPerHour: 3,
      activeRuns: 7,
      visitorsPerAddressHour: 2,
      visitorSeconds: 3_600,
      sweepMs: 60_000,
      purgeDatabase: null,
    });
    for (const [name, value] of [
      ['RELAY_DEMO_WORKFLOWS', ' , '],
      ['RELAY_DEMO_STARTS_PER_HOUR', '0'],
      ['RELAY_DEMO_ACTIVE_RUNS', '10001'],
      ['RELAY_DEMO_VISITOR_HOURS', '169'],
      ['RELAY_DEMO_SWEEP_SECONDS', '9'],
    ] as const) {
      expect(errorFor({ ...PROD, RELAY_HOSTED_DEMO: 'true', [name]: value }).variables).toEqual([
        name,
      ]);
    }
  });
});

describe('secret-put value (REQ-509)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('REQ-509: the file wins over the variable, one trailing newline is dropped, and empty is null', () => {
    const dir = mkdtempSync(join(tmpdir(), 'secret-value-'));
    try {
      const file = join(dir, 'value');
      writeFileSync(file, 'Bearer from-file\n');
      vi.stubEnv('RELAY_SECRET_VALUE', 'Bearer from-env');
      expect(secretToolValueFromProcess()).toBe('Bearer from-env');
      vi.stubEnv('RELAY_SECRET_VALUE_FILE', file);
      expect(secretToolValueFromProcess()).toBe('Bearer from-file');
      writeFileSync(file, '');
      expect(secretToolValueFromProcess()).toBeNull();
      vi.stubEnv('RELAY_SECRET_VALUE_FILE', '');
      vi.stubEnv('RELAY_SECRET_VALUE', '');
      expect(secretToolValueFromProcess()).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Google and GitHub sign-in config (REQ-722)', () => {
  const without = (env: Record<string, string>, ...names: string[]) =>
    Object.fromEntries(Object.entries(env).filter(([k]) => !names.includes(k)));
  const READY = {
    ...BASE,
    RELAY_DEMO_TOKEN: STRONG,
    RELAY_PROFILE: 'production',
    RELAY_PUBLIC_URL: 'https://relay.example.com/',
    RELAY_GOOGLE_CLIENT_ID: 'google-client.apps.googleusercontent.com',
    RELAY_GOOGLE_CLIENT_SECRET: 'google-secret',
    RELAY_GITHUB_CLIENT_ID: 'Ov23liexample',
    RELAY_GITHUB_CLIENT_SECRET: 'github-secret',
  };

  it('REQ-722: each provider with its pair set gets its callback under the public URL', () => {
    const c = loadApiConfig(READY);
    expect(c.signInProviders.google).toEqual({
      clientId: 'google-client.apps.googleusercontent.com',
      clientSecret: 'google-secret',
      redirectUrl: 'https://relay.example.com/auth/google/callback',
      timeoutMs: 10_000,
    });
    expect(c.signInProviders.github?.redirectUrl).toBe(
      'https://relay.example.com/auth/github/callback',
    );
    const googleOnly = without(READY, 'RELAY_GITHUB_CLIENT_ID', 'RELAY_GITHUB_CLIENT_SECRET');
    expect(loadApiConfig(googleOnly).signInProviders.github).toBeNull();
  });

  it('REQ-722: half a pair, or no public URL, fails at startup; graded ignores them', () => {
    expect(errorFor(without(READY, 'RELAY_GOOGLE_CLIENT_SECRET')).variables).toEqual([
      'RELAY_GOOGLE_CLIENT_SECRET',
    ]);
    expect(errorFor(without(READY, 'RELAY_PUBLIC_URL')).variables).toEqual(['RELAY_PUBLIC_URL']);
    expect(
      errorFor({
        ...READY,
        RELAY_OIDC_LOGIN: 'true',
        RELAY_OIDC_PRESET: 'google',
        RELAY_OIDC_CLIENT_ID: 'sso',
        RELAY_OIDC_CLIENT_SECRET: 'sso-secret',
        RELAY_OIDC_REDIRECT_URL: 'https://relay.example.com/auth/oidc/callback',
      }).variables,
    ).toContain('RELAY_GOOGLE_CLIENT_ID');
    const graded = loadApiConfig({ ...READY, RELAY_PROFILE: 'graded' });
    expect(graded.signInProviders).toEqual({ google: null, github: null });
  });
});

describe('terms version config (REQ-727)', () => {
  it('REQ-727: RELAY_TERMS_VERSION defaults, is taken as set, and a malformed one fails at startup', () => {
    const env = { ...BASE, RELAY_DEMO_TOKEN: STRONG };
    expect(loadApiConfig(env).termsVersion).toBe('2026-12-01');
    expect(loadApiConfig({ ...env, RELAY_TERMS_VERSION: 'v2.1' }).termsVersion).toBe('v2.1');
    expect(errorFor({ ...env, RELAY_TERMS_VERSION: 'v 2' }).variables).toEqual([
      'RELAY_TERMS_VERSION',
    ]);
  });
});

describe('sign-up config (REQ-720, REQ-724)', () => {
  it('REQ-724: sign-up is open by default; the Turnstile pair goes together', () => {
    const env = { ...BASE, RELAY_DEMO_TOKEN: STRONG };
    expect(loadApiConfig(env).signup).toEqual({ mode: 'open', turnstile: null });
    const both = loadApiConfig({
      ...env,
      RELAY_SIGNUP: 'invite_only',
      RELAY_TURNSTILE_SITE_KEY: '0x4AAAAexample',
      RELAY_TURNSTILE_SECRET: 'turnstile-secret',
    });
    expect(both.signup).toEqual({
      mode: 'invite_only',
      turnstile: { siteKey: '0x4AAAAexample', secret: 'turnstile-secret', failOpen: false },
    });
    expect(errorFor({ ...env, RELAY_TURNSTILE_SITE_KEY: '0x4AAAAexample' }).variables).toEqual([
      'RELAY_TURNSTILE_SECRET',
    ]);
  });
});
