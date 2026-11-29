import { describe, expect, it } from 'vitest';
import { FLAG_REGISTRY, resolveProfile, type FlagDefinition } from '../../src/flags.js';

const issuesOf = (env: Record<string, string>, proc: 'api' | 'worker' = 'api') => {
  const res = resolveProfile(env, proc);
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
          message: expect.stringMatching(/required when NODE_ENV=production/),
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
          description: expect.any(String),
        },
      ],
    });
    // Each process sees only the flags it reads.
    const api = resolveProfile({}, 'api');
    expect(api.ok && api.flags.map((f) => [f.name, f.value, f.source])).toEqual([
      ['NL_COMPILER_ENABLED', false, 'default'],
      ['OTEL_ENABLED', false, 'default'],
    ]);
    expect(issuesOf({ OTEL_ENABLED: 'yes' })).toEqual([
      { path: 'OTEL_ENABLED', message: 'must be true or false' },
    ]);
    expect(new Set(FLAG_REGISTRY.map((f) => f.name)).size).toBe(FLAG_REGISTRY.length);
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
    const registry = FLAG_REGISTRY as FlagDefinition[];
    registry.push(v2);
    try {
      expect(issuesOf({ RELAY_TEST_V2: 'true' })).toEqual([
        { path: 'RELAY_TEST_V2', message: 'can not be on under RELAY_PROFILE=graded' },
      ]);
      const prod = resolveProfile({ RELAY_PROFILE: 'production' }, 'api');
      expect(prod.ok && prod.flags.find((f) => f.name === 'RELAY_TEST_V2')).toMatchObject({
        value: true,
        source: 'default',
      });
      const graded = resolveProfile({}, 'api');
      expect(graded.ok && graded.flags.find((f) => f.name === 'RELAY_TEST_V2')?.value).toBe(false);
    } finally {
      registry.pop();
    }
  });
});
