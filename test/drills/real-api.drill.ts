import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOCK_WAIT_MS } from '../harness/mock-world.js';
import { STACK_STOP_MS } from '../e2e/support/in-process-stack.js';
import { startDrillStack, type DrillStack } from '../e2e/support/kill-drill.js';
import { startNoDedupeReceiver, type NoDedupeReceiver } from '../e2e/support/no-dedupe-receiver.js';
import {
  createdIds,
  customerIdsSince,
  deleteCustomer,
  drillReport,
  drillRounds,
  STRIPE_ORIGIN,
  stripeTarget,
  stripeTestKey,
  type RoundCount,
} from './support/stripe.js';
import { startStripeStandIn, type StripeStandIn } from './support/stripe-stand-in.js';

// REQ-483, run by hand with `pnpm drill:real-api` and a Stripe sandbox key, never in CI. Each
// round triggers a run whose one step makes a side effect, kills the worker with SIGKILL right
// after the call landed, and lets another worker resume it with the same step key. Stripe test
// mode honours Idempotency-Key, so it should make one customer per round; the local receiver
// ignores the key, so it should act twice. The counts go to RELAY_DRILL_OUT for EXPERIMENTS.md.
const key = stripeTestKey(process.env);
const rounds = drillRounds(process.env);
const target = stripeTarget(process.env);
const ROUND_TIMEOUT_MS = 180_000;
// Room for clock skew between this machine and Stripe when listing what a round created.
const SKEW_S = 600;

const counts: { stripe: RoundCount[]; ignoring: RoundCount[] } = { stripe: [], ignoring: [] };
let origin = STRIPE_ORIGIN;
let standIn: StripeStandIn | undefined;
let receiver: NoDedupeReceiver | undefined;
let drill: DrillStack | undefined;
let sinceStart = 0;
let atStart = new Set<string>();

const git = (...args: string[]): string => execFileSync('git', args, { encoding: 'utf8' }).trim();

beforeAll(async () => {
  if (target === 'stand-in') {
    standIn = await startStripeStandIn(key);
    origin = standIn.origin;
  }
  // A run a failed round left queued can make a customer later; the last sweep deletes it.
  sinceStart = Math.floor(Date.now() / 1000) - SKEW_S;
  atStart = new Set(await customerIdsSince(origin, key, sinceStart));
  receiver = await startNoDedupeReceiver();
  drill = await startDrillStack({
    ssrfAllowlist: [receiver.hostPort, ...(standIn === undefined ? [] : [standIn.hostPort])].join(
      ',',
    ),
  });
  const put = await drill.api('PUT', '/connections/stripe_test', {
    type: 'bearer',
    config: {},
    secrets: { token: key },
    allowed_origins: [origin],
  });
  if (put.status !== 201) throw new Error(`connection answered ${String(put.status)}`);
  // No body: an empty customer is the smallest object Stripe test mode makes from a POST.
  await drill.publishOneStep('wf_stripe_customer', {
    type: 'http_request',
    params: {
      method: 'POST',
      url: `${origin}/v1/customers`,
      headers: { Authorization: { $connection: 'stripe_test' } },
    },
  });
  await drill.publishOneStep('wf_no_dedupe', {
    type: 'http_request',
    params: { method: 'POST', url: receiver.url, body: { order: 'ord_77' } },
  });
}, LOCK_WAIT_MS + 60_000);

afterAll(async () => {
  try {
    const report = drillReport({
      date: new Date(),
      commit: git('rev-parse', 'HEAD'),
      // A drill on uncommitted code can't stand as a release's number (REQ-484).
      dirty: git('status', '--porcelain') !== '',
      node: process.version,
      rounds,
      target,
      stripe: counts.stripe,
      ignoring: counts.ignoring,
    });
    const text = `${JSON.stringify(report, null, 2)}\n`;
    const path = process.env['RELAY_DRILL_OUT'];
    if (path !== undefined && path !== '') writeFileSync(path, text);
    process.stdout.write(text);
  } finally {
    try {
      await drill?.stop();
      // After every worker is gone, so nothing can make another customer behind the sweep.
      for (const id of createdIds(atStart, await customerIdsSince(origin, key, sinceStart)))
        await deleteCustomer(origin, key, id);
    } finally {
      await receiver?.close();
      await standIn?.close();
    }
  }
}, STACK_STOP_MS + 20_000);

describe('real-API duplicate drills (REQ-483)', () => {
  it(
    'REQ-483: Stripe test mode makes one customer per kill -9, and the run keeps that customer',
    async () => {
      if (drill === undefined) throw new Error('drill not started');
      for (let i = 0; i < rounds; i += 1) {
        const since = Math.floor(Date.now() / 1000) - SKEW_S;
        const before = new Set(await customerIdsSince(origin, key, since));
        let made: string[];
        let result;
        try {
          result = await drill.killAfterFirstCall('wf_stripe_customer');
        } finally {
          // Even when the round throws, the customer it made goes, so the sandbox is left as found.
          made = createdIds(before, await customerIdsSince(origin, key, since));
          for (const id of made) await deleteCustomer(origin, key, id);
        }
        const kept = result.run.steps.find((s) => s.node_id === 'act')?.output;
        const body: unknown =
          typeof kept === 'object' && kept !== null ? Reflect.get(kept, 'body') : undefined;
        // Stripe answered the repeat with the first customer, so the run records that one.
        const sameCustomer =
          typeof body === 'object' && body !== null && Reflect.get(body, 'id') === made[0];
        // Counted before asserting, so a round with a duplicate still reports its number.
        counts.stripe.push({
          effects: made.length,
          ok:
            result.crash.signal === 'SIGKILL' && result.run.status === 'succeeded' && sameCustomer,
        });

        expect(result.crash).toEqual({ code: null, signal: 'SIGKILL' });
        expect(result.run.status).toBe('succeeded');
        expect(made).toHaveLength(1);
        expect(sameCustomer).toBe(true);
      }
    },
    rounds * ROUND_TIMEOUT_MS,
  );

  it(
    'REQ-483: a receiver that ignores the key acts twice per kill -9, once per send',
    async () => {
      if (drill === undefined || receiver === undefined) throw new Error('drill not started');
      for (let i = 0; i < rounds; i += 1) {
        const from = receiver.effects.length;
        const { runId, crash, run } = await drill.killAfterFirstCall('wf_no_dedupe');
        const mine = receiver.effects.slice(from);
        const keys = mine.map((e) => e.key);
        counts.ignoring.push({
          effects: mine.length,
          ok:
            crash.signal === 'SIGKILL' &&
            run.status === 'succeeded' &&
            keys.every((k) => k === `${runId}:1`),
        });

        expect(crash).toEqual({ code: null, signal: 'SIGKILL' });
        expect(run.status).toBe('succeeded');
        expect(keys).toEqual([`${runId}:1`, `${runId}:1`]);
      }
    },
    rounds * ROUND_TIMEOUT_MS,
  );
});
