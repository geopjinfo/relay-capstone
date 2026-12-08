import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import config, { DRILL_TESTS, LEVELS } from '../../../vitest.config.js';
import {
  createdIds,
  customerIdsSince,
  deleteCustomer,
  drillReport,
  drillRounds,
  duplicates,
  stripeTarget,
  stripeTestKey,
} from '../../drills/support/stripe.js';
import { startStripeStandIn, type StripeStandIn } from '../../drills/support/stripe-stand-in.js';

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

  it('REQ-483: sends the key to Stripe, or to the committed stand-in, and nowhere else', () => {
    expect(stripeTarget({})).toBe('stripe');
    expect(stripeTarget({ STRIPE_DRILL_TARGET: 'stripe' })).toBe('stripe');
    expect(stripeTarget({ STRIPE_DRILL_TARGET: 'stand-in' })).toBe('stand-in');
    for (const bad of ['https://api.stripe.com.evil.test', 'http://127.0.0.1:4242', 'Stripe'])
      expect(() => stripeTarget({ STRIPE_DRILL_TARGET: bad })).toThrow(/STRIPE_DRILL_TARGET/);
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
        { effects: 1, ok: true },
        { effects: 2, ok: true },
        { effects: 3, ok: true },
        { effects: 0, ok: true },
      ]),
    ).toBe(3);
  });
});

describe('real-API drill report (REQ-483)', () => {
  const base = {
    date: new Date('2026-12-08T00:00:00Z'),
    commit: 'abc123',
    dirty: false,
    node: 'v22.0.0',
    rounds: 2,
    target: 'stripe' as const,
  };

  it('REQ-483: writes date, commit, dirty flag, rounds and the duplicates for each half, and never the key', () => {
    const report = drillReport({
      ...base,
      stripe: [
        { effects: 1, ok: true },
        { effects: 1, ok: true },
      ],
      ignoring: [
        { effects: 2, ok: true },
        { effects: 2, ok: true },
      ],
    });
    expect(report).toEqual({
      req: 'REQ-483',
      date: '2026-12-08T00:00:00.000Z',
      commit: 'abc123',
      dirty: false,
      node: 'v22.0.0',
      rounds: 2,
      complete: true,
      stripe_target: 'stripe',
      stripe: { kills: 2, duplicates: 0 },
      ignores_key: { kills: 2, duplicates: 2 },
    });
    expect(JSON.stringify(report)).not.toMatch(/sk_test|rk_test/);
  });

  it('REQ-483: marks a drill that died partway as incomplete', () => {
    const report = drillReport({
      ...base,
      stripe: [{ effects: 1, ok: true }],
      ignoring: [],
    });
    expect(report['complete']).toBe(false);
    expect(report['stripe']).toEqual({ kills: 1, duplicates: 0 });
  });

  it('REQ-483: marks a drill with a failed check as incomplete, and still counts its duplicates', () => {
    const report = drillReport({
      ...base,
      stripe: [
        { effects: 1, ok: true },
        { effects: 2, ok: false },
      ],
      ignoring: [
        { effects: 2, ok: true },
        { effects: 2, ok: true },
      ],
    });
    expect(report['complete']).toBe(false);
    expect(report['stripe']).toEqual({ kills: 2, duplicates: 1 });
  });
});

describe('Stripe calls against the stand-in (REQ-483)', () => {
  const KEY = 'sk_test_standin1';
  let standIn: StripeStandIn | undefined;
  afterEach(async () => {
    await standIn?.close();
  });

  const create = (origin: string, idem: string, key = KEY): Promise<Response> =>
    fetch(`${origin}/v1/customers`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'idempotency-key': idem },
    });

  it('REQ-483: lists every page of customers, newest first, and deletes one', async () => {
    standIn = await startStripeStandIn(KEY, { pageSize: 2 });
    for (const k of ['a', 'b', 'c', 'd', 'e'])
      expect((await create(standIn.origin, k)).ok).toBe(true);
    const ids = await customerIdsSince(standIn.origin, KEY, 0);
    expect(ids).toEqual(['cus_5', 'cus_4', 'cus_3', 'cus_2', 'cus_1']);
    await deleteCustomer(standIn.origin, KEY, 'cus_3');
    expect((await create(standIn.origin, 'f')).ok).toBe(true);
    // A new customer never takes a deleted one's id.
    expect(await customerIdsSince(standIn.origin, KEY, 0)).toEqual([
      'cus_6',
      'cus_5',
      'cus_4',
      'cus_2',
      'cus_1',
    ]);
  });

  it('REQ-483: the stand-in answers a repeated key with the first customer, as Stripe documents', async () => {
    standIn = await startStripeStandIn(KEY);
    const first: unknown = await (await create(standIn.origin, 'run_1:1')).json();
    const again = await create(standIn.origin, 'run_1:1');
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(await again.json()).toEqual(first);
    expect(standIn.creates()).toBe(2);
    expect(await customerIdsSince(standIn.origin, KEY, 0)).toHaveLength(1);
  });

  it('REQ-483: a wrong key or a failed call throws without the key in the message', async () => {
    standIn = await startStripeStandIn(KEY);
    expect((await create(standIn.origin, 'x', 'sk_test_other')).status).toBe(401);
    const err = await customerIdsSince(standIn.origin, 'sk_test_other', 0).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).toMatch(/answered 401/);
    expect(String(err)).not.toContain('sk_test_other');
    await expect(deleteCustomer(standIn.origin, KEY, 'cus_404')).rejects.toThrow(/answered 404/);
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
      '"drill:real-api": "vitest run --mode drills --project root:drills test/drills/real-api.drill.ts"',
    );
  });

  it('REQ-483: no CI workflow or gate script runs it or reads the Stripe key', () => {
    for (const path of [
      '.github/workflows/ci.yml',
      '.github/workflows/nightly-drills.yml',
      '.github/workflows/pack-verification.yml',
      'scripts/ci-local.sh',
      'scripts/gate-graded.sh',
      'scripts/gate-drills.mjs',
    ]) {
      const text = read(path);
      expect(text).not.toContain('drill:real-api');
      expect(text).not.toContain('--mode drills');
      expect(text).not.toContain('STRIPE_TEST_SECRET_KEY');
    }
  });
});
