import { describe, expect, it } from 'vitest';
import { ConfigError, loadWorkerConfig } from '../../src/config.js';

const BASE = {
  DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
  AI_MODEL: 'alpha-small',
  AI_API_KEY: 'mock-key',
};
const MULTI = {
  ...BASE,
  RELAY_PROFILE: 'production',
  RELAY_TENANCY: 'multi',
  RELAY_EMAIL_TRANSPORT: 'smtp',
  RELAY_SMTP_URL: 'smtps://relay@mail.example.com',
  RELAY_EMAIL_FROM: 'Relay <relay@example.com>',
  MOCK_WORLD_URL: 'http://mock-world:9210',
};
const VAR = 'RELAY_ORG_AI_BASE_URL';

function errorFor(env: Record<string, string>): ConfigError {
  try {
    loadWorkerConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return err;
    throw err;
  }
  throw new Error('config loaded');
}

describe('per-org model routing (REQ-719 part three)', () => {
  it('REQ-719: parses each org and its model base URL; unset or blank routes nothing', () => {
    const c = loadWorkerConfig({
      ...MULTI,
      [VAR]: ' org_trial = http://trial-model:9212/v1 , org_b=https://models.example.com/v1 ',
    });
    expect(c.ai.orgRoutes).toEqual([
      { orgId: 'org_trial', baseUrl: 'http://trial-model:9212/v1' },
      { orgId: 'org_b', baseUrl: 'https://models.example.com/v1' },
    ]);
    expect(loadWorkerConfig(MULTI).ai.orgRoutes).toEqual([]);
    expect(loadWorkerConfig({ ...MULTI, [VAR]: '' }).ai.orgRoutes).toEqual([]);
  });

  it('REQ-719: a malformed value stops the worker without echoing it', () => {
    for (const bad of [
      'org_trial',
      'org_trial=',
      '=http://trial-model:9212/v1',
      'ws_trial=http://trial-model:9212/v1',
      'Org_Trial=http://trial-model:9212/v1',
      'org_trial=trial-model:9212',
      'org_trial=ftp://trial-model/v1',
      'org_trial=http://user:pass@trial-model:9212/v1',
      'org_trial=http://trial-model:9212/v1?key=1',
      'org_trial=http://trial-model:9212/v1#x',
      'org_trial=http://trial-model:9212/v1?',
      'org_trial=http://trial-model:9212/v1#',
      'org_trial=http://a:1/v1,org_trial=http://b:2/v1',
      'org_trial=http://a:1/v1;org_b=http://b:2/v1',
    ]) {
      const err = errorFor({ ...MULTI, [VAR]: bad });
      expect(err.variables, bad).toEqual([VAR]);
      expect(err.message, bad).not.toContain(bad);
    }
  });

  it('REQ-719: single mode, the graded profile and a recorded worker refuse it', () => {
    const value = 'org_trial=http://trial-model:9212/v1';
    const single = errorFor({ ...BASE, RELAY_PROFILE: 'production', [VAR]: value });
    expect(single.variables).toEqual([VAR]);
    expect(single.message).toContain(`${VAR}: needs RELAY_TENANCY=multi`);
    const graded = errorFor({ ...BASE, [VAR]: value });
    expect(graded.variables).toEqual([VAR]);
    expect(graded.message).toContain(`${VAR}: is refused under the graded profile`);
    const recorded = errorFor({
      ...MULTI,
      AI_PROVIDER: 'recorded',
      AI_RECORDINGS_FILE: '/tmp/answers.jsonl',
      [VAR]: value,
    });
    expect(recorded.variables).toEqual([VAR]);
    expect(recorded.message).toContain(
      `${VAR}: makes live calls, which AI_PROVIDER=recorded never does`,
    );
  });

  it("REQ-719: a route's host is a protected service: denied to tenants' steps and never listable in the org egress exception", () => {
    const value = 'org_trial=http://trial-model:9212/v1';
    expect(loadWorkerConfig({ ...MULTI, [VAR]: value }).ssrf.deny).toContain('trial-model');
    const err = errorFor({
      ...MULTI,
      [VAR]: value,
      RELAY_ORG_EGRESS_ALLOW: 'org_trial=trial-model:9212',
    });
    expect(err.variables).toEqual(['RELAY_ORG_EGRESS_ALLOW']);
  });
});
