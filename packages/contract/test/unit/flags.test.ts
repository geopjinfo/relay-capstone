import { describe, expect, it } from 'vitest';
import {
  FLAG_NAMES,
  FLAG_REGISTRY,
  FlagsResponse,
  flagOn,
  GradedFlagsResponse,
  ProductionFlagsResponse,
  resolveProfile,
  type FlagDefinition,
} from '../../src/flags.js';

const issuesOf = (
  env: Record<string, string>,
  registry: readonly FlagDefinition[] = FLAG_REGISTRY,
) => {
  const res = resolveProfile(env, 'api', registry);
  return res.ok ? [] : res.issues;
};

describe('profile and flag registry', () => {
  it('REQ-201: an unset profile is graded outside production', () => {
    for (const NODE_ENV of ['development', 'test']) {
      const res = resolveProfile({ NODE_ENV }, 'api');
      expect(res).toMatchObject({ ok: true, profile: 'graded' });
    }
  });

  it('REQ-201: NODE_ENV=production with no explicit profile refuses to start, naming the variable', () => {
    for (const RELAY_PROFILE of [undefined, '']) {
      const env: Record<string, string> = { NODE_ENV: 'production' };
      if (RELAY_PROFILE !== undefined) env['RELAY_PROFILE'] = RELAY_PROFILE;
      expect(issuesOf(env)).toEqual([
        {
          path: 'RELAY_PROFILE',
          message: 'is required when NODE_ENV=production (graded or production)',
        },
      ]);
    }
    expect(
      resolveProfile({ NODE_ENV: 'production', RELAY_PROFILE: 'graded' }, 'api'),
    ).toMatchObject({
      ok: true,
      profile: 'graded',
    });
    expect(issuesOf({ RELAY_PROFILE: 'prod' })).toEqual([
      { path: 'RELAY_PROFILE', message: 'must be graded or production' },
    ]);
  });

  it('REQ-201: every flag comes from the one registry, with its value and where it came from', () => {
    const res = resolveProfile({ OTEL_ENABLED: 'true' }, 'worker');
    expect(res).toEqual({
      ok: true,
      profile: 'graded',
      flags: [
        {
          name: 'OTEL_ENABLED',
          value: true,
          source: 'env',
          graded: 'settable',
          description: 'OpenTelemetry traces to OTEL_EXPORTER_OTLP_ENDPOINT',
        },
        {
          name: 'RELAY_EXT_CATALOG',
          value: false,
          source: 'default',
          graded: 'forced_off',
          description:
            'Loads the extension node catalog beside the pack catalog, never merged into it (REQ-207)',
        },
        {
          name: 'RELAY_AI_STRUCTURED_OUTPUT',
          value: false,
          source: 'default',
          graded: 'forced_off',
          description: FLAG_REGISTRY.find((f) => f.name === 'RELAY_AI_STRUCTURED_OUTPUT')
            ?.description,
        },
        {
          name: 'RELAY_AI_GATEWAY',
          value: false,
          source: 'default',
          graded: 'forced_off',
          description: FLAG_REGISTRY.find((f) => f.name === 'RELAY_AI_GATEWAY')?.description,
        },
        {
          name: 'RELAY_SSRF_GUARD',
          value: false,
          source: 'default',
          graded: 'forced_off',
          description: FLAG_REGISTRY.find((f) => f.name === 'RELAY_SSRF_GUARD')?.description,
        },
        {
          name: 'RELAY_SECRETS',
          value: false,
          source: 'default',
          graded: 'forced_off',
          description: FLAG_REGISTRY.find((f) => f.name === 'RELAY_SECRETS')?.description,
        },
        {
          name: 'RELAY_ENFORCE_LIMITS',
          value: false,
          source: 'default',
          graded: 'forced_off',
          description: FLAG_REGISTRY.find((f) => f.name === 'RELAY_ENFORCE_LIMITS')?.description,
        },
        {
          name: 'RELAY_NOTIFY_WAKE',
          value: false,
          source: 'default',
          graded: 'forced_off',
          description: FLAG_REGISTRY.find((f) => f.name === 'RELAY_NOTIFY_WAKE')?.description,
        },
        {
          name: 'RELAY_WEBHOOKS',
          value: false,
          source: 'default',
          graded: 'forced_off',
          description: FLAG_REGISTRY.find((f) => f.name === 'RELAY_WEBHOOKS')?.description,
        },
      ],
    });
    // Each process sees only the flags it reads.
    const api = resolveProfile({}, 'api');
    expect(api.ok && api.flags.map((f) => [f.name, f.value, f.source])).toEqual([
      ['NL_COMPILER_ENABLED', false, 'default'],
      ['OTEL_ENABLED', false, 'default'],
      ['RELAY_EXT_CATALOG', false, 'default'],
      ['RELAY_AI_GATEWAY', false, 'default'],
      ['RELAY_API_KEYS', false, 'default'],
      ['RELAY_DEMO_TOKEN_DISABLED', false, 'default'],
      ['RELAY_LOCAL_LOGIN', false, 'default'],
      ['RELAY_OIDC_LOGIN', false, 'default'],
      ['RELAY_SAML_LOGIN', false, 'default'],
      ['RELAY_LIVE_EDIT', false, 'default'],
      ['RELAY_SECRETS', false, 'default'],
      ['RELAY_SCHEDULES', false, 'default'],
      ['RELAY_TRIGGER_IDEMPOTENCY', false, 'default'],
      ['RELAY_NO_SELF_APPROVAL', false, 'default'],
      ['RELAY_SECURITY_HEADERS', false, 'default'],
      ['RELAY_DOCS_AUTH', false, 'default'],
      ['RELAY_WORKFLOW_USAGE', false, 'default'],
      ['RELAY_RATE_LIMITS', false, 'default'],
      ['RELAY_ENFORCE_LIMITS', false, 'default'],
      ['RELAY_EVENT_STREAM', false, 'default'],
      ['RELAY_QUEUE_ADMISSION', false, 'default'],
      ['RELAY_PRIORITY', false, 'default'],
      ['RELAY_RETENTION', false, 'default'],
      ['RELAY_WEBHOOKS', false, 'default'],
      ['RELAY_RECOVERY', false, 'default'],
      ['RELAY_FAILURE_ROUTING', false, 'default'],
      ['RELAY_AI_INPUT_GUARD', false, 'default'],
    ]);
    expect(issuesOf({ OTEL_ENABLED: 'yes' })).toEqual([
      { path: 'OTEL_ENABLED', message: 'must be true or false' },
    ]);
    expect(new Set(FLAG_REGISTRY.map((f) => f.name)).size).toBe(FLAG_REGISTRY.length);
  });

  it('REQ-751: usage metering is off by default in production and refused under graded', () => {
    const graded = resolveProfile({}, 'api');
    expect(graded.ok && graded.flags.some(({ name }) => name === 'RELAY_USAGE_METERING')).toBe(
      false,
    );
    expect(issuesOf({ RELAY_USAGE_METERING: 'true' })).toEqual([
      expect.objectContaining({ path: 'RELAY_USAGE_METERING' }),
    ]);
    const production = resolveProfile({ RELAY_PROFILE: 'production' }, 'api');
    expect(
      production.ok && production.flags.find(({ name }) => name === 'RELAY_USAGE_METERING'),
    ).toMatchObject({ value: false, source: 'default' });
  });

  it('REQ-771: Stripe billing is off by default in production and refused under graded', () => {
    const graded = resolveProfile({}, 'api');
    expect(graded.ok && graded.flags.some(({ name }) => name === 'RELAY_BILLING')).toBe(false);
    expect(issuesOf({ RELAY_BILLING: 'true' })).toEqual([
      expect.objectContaining({ path: 'RELAY_BILLING' }),
    ]);
    const production = resolveProfile({ RELAY_PROFILE: 'production' }, 'api');
    expect(
      production.ok && production.flags.find(({ name }) => name === 'RELAY_BILLING'),
    ).toMatchObject({ value: false, source: 'default' });
  });

  it('REQ-437: Admin integrations are opt-in in production and absent from graded flags', () => {
    const graded = resolveProfile({}, 'api');
    expect(graded.ok && graded.flags.some(({ name }) => name === 'RELAY_ADMIN_INTEGRATIONS')).toBe(
      false,
    );
    expect(issuesOf({ RELAY_ADMIN_INTEGRATIONS: 'true' })).toEqual([
      expect.objectContaining({ path: 'RELAY_ADMIN_INTEGRATIONS' }),
    ]);

    const env = { RELAY_PROFILE: 'production' };
    const defaults = resolveProfile(env, 'api');
    const enabled = resolveProfile({ ...env, RELAY_ADMIN_INTEGRATIONS: 'true' }, 'api');
    expect(
      defaults.ok && defaults.flags.find(({ name }) => name === 'RELAY_ADMIN_INTEGRATIONS'),
    ).toMatchObject({ value: false, source: 'default' });
    expect(
      enabled.ok && enabled.flags.find(({ name }) => name === 'RELAY_ADMIN_INTEGRATIONS'),
    ).toMatchObject({ value: true, source: 'env' });
  });

  it('REQ-287: approval policies are opt-in in production and refused under graded', () => {
    const graded = resolveProfile({}, 'api');
    expect(graded.ok && graded.flags.some(({ name }) => name === 'RELAY_APPROVAL_POLICIES')).toBe(
      false,
    );
    expect(issuesOf({ RELAY_APPROVAL_POLICIES: 'true' })).toEqual([
      expect.objectContaining({ path: 'RELAY_APPROVAL_POLICIES' }),
    ]);

    const env = { RELAY_PROFILE: 'production' };
    const defaults = resolveProfile(env, 'api');
    const enabled = resolveProfile({ ...env, RELAY_APPROVAL_POLICIES: 'true' }, 'api');
    expect(
      defaults.ok && defaults.flags.find(({ name }) => name === 'RELAY_APPROVAL_POLICIES'),
    ).toMatchObject({ value: false, source: 'default' });
    expect(
      enabled.ok && enabled.flags.find(({ name }) => name === 'RELAY_APPROVAL_POLICIES'),
    ).toMatchObject({ value: true, source: 'env' });
  });

  it('REQ-493: OpenAPI integrations are opt-in in production and refused under graded', () => {
    expect(issuesOf({ RELAY_OPENAPI_IMPORT: 'true' })).toEqual([
      expect.objectContaining({ path: 'RELAY_OPENAPI_IMPORT' }),
    ]);
    const env = { RELAY_PROFILE: 'production' };
    const defaults = resolveProfile(env, 'api');
    const enabled = resolveProfile({ ...env, RELAY_OPENAPI_IMPORT: 'true' }, 'api');
    expect(
      defaults.ok && defaults.flags.find(({ name }) => name === 'RELAY_OPENAPI_IMPORT'),
    ).toMatchObject({ value: false, source: 'default' });
    expect(
      enabled.ok && enabled.flags.find(({ name }) => name === 'RELAY_OPENAPI_IMPORT'),
    ).toMatchObject({ value: true, source: 'env' });
  });

  it('REQ-281: the cost ledger is opt-in for production workers and refused under graded', () => {
    const graded = resolveProfile({ RELAY_COST_LEDGER: 'true' }, 'worker');
    expect(graded.ok ? [] : graded.issues).toEqual([
      expect.objectContaining({ path: 'RELAY_COST_LEDGER' }),
    ]);
    const env = { RELAY_PROFILE: 'production' };
    const defaults = resolveProfile(env, 'worker');
    const enabled = resolveProfile({ ...env, RELAY_COST_LEDGER: 'true' }, 'worker');
    expect(
      defaults.ok && defaults.flags.find(({ name }) => name === 'RELAY_COST_LEDGER'),
    ).toMatchObject({ value: false, source: 'default' });
    expect(
      enabled.ok && enabled.flags.find(({ name }) => name === 'RELAY_COST_LEDGER'),
    ).toMatchObject({ value: true, source: 'env' });
  });

  it('REQ-584: retry policies are opt-in for the production api and worker and refused under graded', () => {
    expect(issuesOf({ RELAY_RETRY_POLICIES: 'true' })).toEqual([
      expect.objectContaining({ path: 'RELAY_RETRY_POLICIES' }),
    ]);
    const env = { RELAY_PROFILE: 'production' };
    for (const service of ['api', 'worker'] as const) {
      const defaults = resolveProfile(env, service);
      const enabled = resolveProfile({ ...env, RELAY_RETRY_POLICIES: 'true' }, service);
      expect(defaults.ok && flagOn(defaults.flags, 'RELAY_RETRY_POLICIES')).toBe(false);
      expect(enabled.ok && flagOn(enabled.flags, 'RELAY_RETRY_POLICIES')).toBe(true);
    }
  });

  it('REQ-283: eval suites are opt-in for the production api and refused under graded', () => {
    expect(issuesOf({ RELAY_EVAL_SUITES: 'true' })).toEqual([
      expect.objectContaining({ path: 'RELAY_EVAL_SUITES' }),
    ]);
    const env = { RELAY_PROFILE: 'production' };
    const defaults = resolveProfile(env, 'api');
    const enabled = resolveProfile({ ...env, RELAY_EVAL_SUITES: 'true' }, 'api');
    expect(defaults.ok && flagOn(defaults.flags, 'RELAY_EVAL_SUITES')).toBe(false);
    expect(enabled.ok && flagOn(enabled.flags, 'RELAY_EVAL_SUITES')).toBe(true);
    // The worker runs the cases, so it reads the flag too.
    const worker = resolveProfile({ ...env, RELAY_EVAL_SUITES: 'true' }, 'worker');
    expect(worker.ok && flagOn(worker.flags, 'RELAY_EVAL_SUITES')).toBe(true);
  });
  it('REQ-417: AI budgets are opt-in for the production api and refused under graded', () => {
    expect(issuesOf({ RELAY_AI_BUDGETS: 'true' })).toEqual([
      expect.objectContaining({ path: 'RELAY_AI_BUDGETS' }),
    ]);
    const env = { RELAY_PROFILE: 'production' };
    const defaults = resolveProfile(env, 'api');
    const enabled = resolveProfile({ ...env, RELAY_AI_BUDGETS: 'true' }, 'api');
    expect(defaults.ok && flagOn(defaults.flags, 'RELAY_AI_BUDGETS')).toBe(false);
    expect(enabled.ok && flagOn(enabled.flags, 'RELAY_AI_BUDGETS')).toBe(true);
    // Workers read it too: they hold each AI step against the budgets (part two).
    const worker = resolveProfile({ ...env, RELAY_AI_BUDGETS: 'true' }, 'worker');
    expect(worker.ok && flagOn(worker.flags, 'RELAY_AI_BUDGETS')).toBe(true);
  });

  it('REQ-238: failure routing is opt-in for the production api and forced off under graded', () => {
    const env = { RELAY_PROFILE: 'production' };
    const defaults = resolveProfile(env, 'api');
    const enabled = resolveProfile({ ...env, RELAY_FAILURE_ROUTING: 'true' }, 'api');
    expect(defaults.ok && flagOn(defaults.flags, 'RELAY_FAILURE_ROUTING')).toBe(false);
    expect(enabled.ok && flagOn(enabled.flags, 'RELAY_FAILURE_ROUTING')).toBe(true);
    expect(issuesOf({ RELAY_FAILURE_ROUTING: 'true' })).toEqual([
      expect.objectContaining({ path: 'RELAY_FAILURE_ROUTING' }),
    ]);
  });

  it('REQ-499: the input guard is opt-in for the production api and forced off under graded', () => {
    const env = { RELAY_PROFILE: 'production' };
    const defaults = resolveProfile(env, 'api');
    const enabled = resolveProfile({ ...env, RELAY_AI_INPUT_GUARD: 'true' }, 'api');
    expect(defaults.ok && flagOn(defaults.flags, 'RELAY_AI_INPUT_GUARD')).toBe(false);
    expect(enabled.ok && flagOn(enabled.flags, 'RELAY_AI_INPUT_GUARD')).toBe(true);
    expect(issuesOf({ RELAY_AI_INPUT_GUARD: 'true' })).toEqual([
      expect.objectContaining({ path: 'RELAY_AI_INPUT_GUARD' }),
    ]);
  });

  it('REQ-201: graded keeps v1 flags at their v1 default and a forced_off flag on under graded fails to start', () => {
    for (const def of FLAG_REGISTRY) {
      // A v1 flag defaults off in every profile, as it did at v1.0-graded.
      if (def.graded === 'settable') expect(def.defaults.graded).toBe(false);
      // A v2 flag is never on by default under graded.
      expect(def.defaults.graded).toBe(false);
    }
    const v2: FlagDefinition = {
      name: 'RELAY_TEST_V2',
      description: 'test row',
      graded: 'forced_off',
      defaults: { graded: false, production: true },
      readBy: ['api'],
    };
    const registry = [...FLAG_REGISTRY, v2];
    expect(issuesOf({ RELAY_TEST_V2: 'true' }, registry)).toEqual([
      { path: 'RELAY_TEST_V2', message: 'can not be on under RELAY_PROFILE=graded' },
    ]);
    const prod = resolveProfile({ RELAY_PROFILE: 'production' }, 'api', registry);
    expect(prod.ok && prod.flags.find((f) => f.name === 'RELAY_TEST_V2')).toMatchObject({
      value: true,
      source: 'default',
    });
    const graded = resolveProfile({}, 'api', registry);
    expect(graded.ok && graded.flags.find((f) => f.name === 'RELAY_TEST_V2')?.value).toBe(false);
  });

  it('REQ-207: RELAY_EXT_CATALOG is a v2 flag both processes read, off by default in every profile', () => {
    expect(FLAG_REGISTRY.find((f) => f.name === 'RELAY_EXT_CATALOG')).toMatchObject({
      graded: 'forced_off',
      defaults: { graded: false, production: false },
      readBy: ['api', 'worker'],
    });
    for (const reader of ['api', 'worker'] as const) {
      expect(resolveProfile({ RELAY_EXT_CATALOG: 'true' }, reader)).toEqual({
        ok: false,
        issues: [
          { path: 'RELAY_EXT_CATALOG', message: 'can not be on under RELAY_PROFILE=graded' },
        ],
      });
      const prod = resolveProfile(
        { RELAY_PROFILE: 'production', RELAY_EXT_CATALOG: 'true' },
        reader,
      );
      expect(prod.ok && flagOn(prod.flags, 'RELAY_EXT_CATALOG')).toBe(true);
      const off = resolveProfile({ RELAY_PROFILE: 'production' }, reader);
      expect(off.ok && flagOn(off.flags, 'RELAY_EXT_CATALOG')).toBe(false);
    }
    expect(flagOn([], 'RELAY_EXT_CATALOG')).toBe(false);
    // flagOn's name type is FLAG_NAMES, so it has to list the registry exactly.
    expect(FLAG_REGISTRY.map((f) => f.name)).toEqual([...FLAG_NAMES]);
  });

  it('REQ-212 REQ-276: API keys are on and the demo token is off by default under production, and graded refuses both', () => {
    expect(FLAG_REGISTRY.find((f) => f.name === 'RELAY_API_KEYS')).toMatchObject({
      graded: 'forced_off',
      defaults: { graded: false, production: true },
      readBy: ['api'],
    });
    expect(FLAG_REGISTRY.find((f) => f.name === 'RELAY_DEMO_TOKEN_DISABLED')).toMatchObject({
      graded: 'forced_off',
      defaults: { graded: false, production: true },
      readBy: ['api'],
    });
    const prod = resolveProfile({ RELAY_PROFILE: 'production' }, 'api');
    expect(prod.ok && flagOn(prod.flags, 'RELAY_API_KEYS')).toBe(true);
    expect(prod.ok && flagOn(prod.flags, 'RELAY_DEMO_TOKEN_DISABLED')).toBe(true);
    for (const name of ['RELAY_API_KEYS', 'RELAY_DEMO_TOKEN_DISABLED']) {
      expect(resolveProfile({ [name]: 'true' }, 'api')).toEqual({
        ok: false,
        issues: [{ path: name, message: 'can not be on under RELAY_PROFILE=graded' }],
      });
    }
    // The worker never authenticates callers, so it doesn't read either.
    const worker = resolveProfile({ RELAY_PROFILE: 'production' }, 'worker');
    expect(worker.ok && worker.flags.map((f) => f.name)).not.toContain('RELAY_API_KEYS');
  });

  it('REQ-214: RELAY_NO_SELF_APPROVAL is an api-only v2 flag, off in every profile, refused under graded', () => {
    expect(FLAG_REGISTRY.find((f) => f.name === 'RELAY_NO_SELF_APPROVAL')).toMatchObject({
      graded: 'forced_off',
      defaults: { graded: false, production: false },
      readBy: ['api'],
    });
    expect(resolveProfile({ RELAY_NO_SELF_APPROVAL: 'true' }, 'api')).toEqual({
      ok: false,
      issues: [
        { path: 'RELAY_NO_SELF_APPROVAL', message: 'can not be on under RELAY_PROFILE=graded' },
      ],
    });
    const prod = resolveProfile(
      { RELAY_PROFILE: 'production', RELAY_NO_SELF_APPROVAL: 'true' },
      'api',
    );
    expect(prod.ok && flagOn(prod.flags, 'RELAY_NO_SELF_APPROVAL')).toBe(true);
  });

  it('REQ-268: RELAY_SSRF_GUARD is a v2 flag the worker reads, on by default only under production', () => {
    expect(FLAG_REGISTRY.find((f) => f.name === 'RELAY_SSRF_GUARD')).toMatchObject({
      graded: 'forced_off',
      defaults: { graded: false, production: true },
      readBy: ['worker'],
    });
    expect(resolveProfile({ RELAY_SSRF_GUARD: 'true' }, 'worker')).toEqual({
      ok: false,
      issues: [{ path: 'RELAY_SSRF_GUARD', message: 'can not be on under RELAY_PROFILE=graded' }],
    });
    const prod = resolveProfile({ RELAY_PROFILE: 'production' }, 'worker');
    expect(prod.ok && flagOn(prod.flags, 'RELAY_SSRF_GUARD')).toBe(true);
    const off = resolveProfile(
      { RELAY_PROFILE: 'production', RELAY_SSRF_GUARD: 'false' },
      'worker',
    );
    expect(off.ok && flagOn(off.flags, 'RELAY_SSRF_GUARD')).toBe(false);
  });

  it('REQ-229: RELAY_TRIGGER_IDEMPOTENCY is a v2 flag the api reads, on by default only under production', () => {
    expect(FLAG_REGISTRY.find((f) => f.name === 'RELAY_TRIGGER_IDEMPOTENCY')).toMatchObject({
      graded: 'forced_off',
      defaults: { graded: false, production: true },
      readBy: ['api'],
    });
    const prod = resolveProfile({ RELAY_PROFILE: 'production' }, 'api');
    expect(prod.ok && flagOn(prod.flags, 'RELAY_TRIGGER_IDEMPOTENCY')).toBe(true);
  });

  it('REQ-233: RELAY_SCHEDULES is a v2 flag the api reads, on by default only under production', () => {
    expect(FLAG_REGISTRY.find((f) => f.name === 'RELAY_SCHEDULES')).toMatchObject({
      graded: 'forced_off',
      defaults: { graded: false, production: true },
      readBy: ['api'],
    });
    const prod = resolveProfile({ RELAY_PROFILE: 'production' }, 'api');
    expect(prod.ok && flagOn(prod.flags, 'RELAY_SCHEDULES')).toBe(true);
  });

  it('REQ-220: RELAY_LIVE_EDIT is a v2 flag the api reads, off by default in both profiles', () => {
    expect(FLAG_REGISTRY.find((f) => f.name === 'RELAY_LIVE_EDIT')).toMatchObject({
      graded: 'forced_off',
      defaults: { graded: false, production: false },
      readBy: ['api'],
    });
    expect(resolveProfile({ RELAY_LIVE_EDIT: 'true' }, 'api')).toEqual({
      ok: false,
      issues: [{ path: 'RELAY_LIVE_EDIT', message: 'can not be on under RELAY_PROFILE=graded' }],
    });
    const on = resolveProfile({ RELAY_PROFILE: 'production', RELAY_LIVE_EDIT: 'true' }, 'api');
    expect(on.ok && flagOn(on.flags, 'RELAY_LIVE_EDIT')).toBe(true);
  });

  it('REQ-428: RELAY_AI_STRUCTURED_OUTPUT is a worker-only v2 flag, off in both profiles', () => {
    expect(FLAG_REGISTRY.find((f) => f.name === 'RELAY_AI_STRUCTURED_OUTPUT')).toMatchObject({
      graded: 'forced_off',
      defaults: { graded: false, production: false },
      readBy: ['worker'],
    });
    expect(resolveProfile({ RELAY_AI_STRUCTURED_OUTPUT: 'true' }, 'worker').ok).toBe(false);
    const api = resolveProfile({ RELAY_PROFILE: 'production' }, 'api');
    expect(api.ok && api.flags.some((f) => f.name === 'RELAY_AI_STRUCTURED_OUTPUT')).toBe(false);
  });
});

it('REQ-548: the desk is opt-in under production and cannot be enabled under graded', () => {
  const name = 'RELAY_SUPPORT_DESK';
  const production = resolveProfile({ RELAY_PROFILE: 'production' }, 'api');
  expect(production.ok && production.flags.find((flag) => flag.name === name)?.value).toBe(false);
  const optedIn = resolveProfile({ RELAY_PROFILE: 'production', [name]: 'true' }, 'api');
  expect(optedIn.ok && optedIn.flags.find((flag) => flag.name === name)?.value).toBe(true);
  const graded = resolveProfile({ RELAY_PROFILE: 'graded' }, 'api');
  expect(graded.ok && graded.flags.some((flag) => flag.name === name)).toBe(false);
  expect(resolveProfile({ RELAY_PROFILE: 'graded', [name]: 'true' }, 'api').ok).toBe(false);
});

it("REQ-373: the flags response may carry the api's step ceiling, a whole number of at least 1", () => {
  const ok = { profile: 'graded', flags: [], step_ceiling: 1000 };
  expect(FlagsResponse.parse(ok)).toEqual(ok);
  expect(FlagsResponse.parse({ profile: 'graded', flags: [] })).toEqual({
    profile: 'graded',
    flags: [],
  });
  expect(() => FlagsResponse.parse({ ...ok, step_ceiling: 0 })).toThrow();
  expect(() => FlagsResponse.parse({ ...ok, step_ceiling: 1.5 })).toThrow();
});

it('REQ-373: production flags must carry the step ceiling, and graded flags keep the v1 shape without it', () => {
  expect(
    ProductionFlagsResponse.parse({ profile: 'production', flags: [], step_ceiling: 300 }),
  ).toEqual({ profile: 'production', flags: [], step_ceiling: 300 });
  expect(() => ProductionFlagsResponse.parse({ profile: 'production', flags: [] })).toThrow();
  expect(GradedFlagsResponse.parse({ profile: 'graded', flags: [] })).toEqual({
    profile: 'graded',
    flags: [],
  });
  expect(() =>
    GradedFlagsResponse.parse({ profile: 'graded', flags: [], step_ceiling: 300 }),
  ).toThrow();
});
