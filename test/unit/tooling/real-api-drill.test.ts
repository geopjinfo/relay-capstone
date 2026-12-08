import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import config, { DRILL_TESTS, LEVELS } from '../../../vitest.config.js';
import {
  createdIds,
  drillRounds,
  duplicates,
  stripeOrigin,
  stripeTestKey,
} from '../../drills/support/stripe.js';

const read = (path: string): string =>
  readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');

describe('real-API drill settings (REQ-483)', () => {
  it('REQ-483: takes only a Stripe test-mode key and says what is missing', () => {
    expect(() => stripeTestKey({})).toThrow(/STRIPE_TEST_SECRET_KEY is not set/);
    expect(() => stripeTestKey({ STRIPE_TEST_SECRET_KEY: '' })).toThrow(/not set/);
    for (const bad of [
      'sk_live_abc123',
      'rk_live_abc123',
      'pk_test_abc123',
      'sk_test_',
      'sk_test_a b',
    ])
      expect(() => stripeTestKey({ STRIPE_TEST_SECRET_KEY: bad })).toThrow(/test-mode key/);
    expect(stripeTestKey({ STRIPE_TEST_SECRET_KEY: 'sk_test_abc123' })).toBe('sk_test_abc123');
    expect(stripeTestKey({ STRIPE_TEST_SECRET_KEY: 'rk_test_XYZ9' })).toBe('rk_test_XYZ9');
  });

  it('REQ-483: sends the key to Stripe, or only to a loopback stand-in', () => {
    expect(stripeOrigin({})).toBe('https://api.stripe.com');
    expect(stripeOrigin({ STRIPE_DRILL_ORIGIN: 'http://127.0.0.1:4242' })).toBe(
      'http://127.0.0.1:4242',
    );
    for (const bad of [
      'https://api.stripe.com.evil.test',
      'http://api.stripe.com',
      'http://127.0.0.1:4242/v1',
      'http://localhost:4242',
      'https://example.com',
    ])
      expect(() => stripeOrigin({ STRIPE_DRILL_ORIGIN: bad })).toThrow(/STRIPE_DRILL_ORIGIN/);
  });

  it('REQ-483: runs 3 rounds unless RELAY_DRILL_ROUNDS asks for 1 to 20', () => {
    expect(drillRounds({})).toBe(3);
    expect(drillRounds({ RELAY_DRILL_ROUNDS: '10' })).toBe(10);
    for (const bad of ['0', '21', '2.5', 'ten'])
      expect(() => drillRounds({ RELAY_DRILL_ROUNDS: bad })).toThrow(/1 to 20/);
  });

  it('REQ-483: counts what a round created and the effects past the first', () => {
    expect(createdIds(new Set(['cus_a', 'cus_b']), ['cus_c', 'cus_a', 'cus_b'])).toEqual(['cus_c']);
    expect(createdIds(new Set(), [])).toEqual([]);
    expect(
      duplicates([
        { sends: 2, effects: 1 },
        { sends: 2, effects: 2 },
        { sends: 2, effects: 3 },
        { sends: 1, effects: 0 },
      ]),
    ).toBe(3);
  });
});

describe('real-API drill stays out of the suites and CI (REQ-483)', () => {
  const names = (mode: string) =>
    (config({ mode, command: 'serve' }).test?.projects ?? []).flatMap((p) =>
      typeof p === 'object' && 'test' in p && p.test.name !== undefined ? [p.test.name] : [],
    );

  it('REQ-483: only --mode drills loads the drill project, and no test level matches a drill file', () => {
    for (const mode of ['test', 'graded', 'browser'])
      expect(names(mode)).not.toContain('root:drills');
    expect(names('drills')).toContain('root:drills');
    expect(DRILL_TESTS.endsWith('.drill.ts')).toBe(true);
    for (const globs of Object.values(LEVELS))
      for (const glob of globs) expect(glob.endsWith('.drill.ts')).toBe(false);
    expect(read('package.json')).toContain(
      '"drill:real-api": "vitest run --mode drills --project root:drills"',
    );
  });

  it('REQ-483: no CI workflow or gate script runs it or reads the Stripe key', () => {
    for (const path of [
      '.github/workflows/ci.yml',
      '.github/workflows/nightly-drills.yml',
      'scripts/ci-local.sh',
      'scripts/gate-graded.sh',
    ]) {
      const text = read(path);
      expect(text).not.toContain('drill:real-api');
      expect(text).not.toContain('--mode drills');
      expect(text).not.toContain('STRIPE_TEST_SECRET_KEY');
    }
  });
});
