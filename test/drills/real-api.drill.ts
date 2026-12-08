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
  drillRounds,
  duplicates,
  stripeOrigin,
  stripeTestKey,
  type RoundCount,
} from './support/stripe.js';

// REQ-483, run by hand with `pnpm drill:real-api` and a Stripe sandbox key, never in CI. Each
// round triggers a run whose one step makes a side effect, kills the worker with SIGKILL right
// after the call landed, and lets another worker resume it with the same step key. Stripe test
// mode honours Idempotency-Key, so it should make one customer per round; the local receiver
// ignores the key, so it should act twice. The counts go to RELAY_DRILL_OUT for EXPERIMENTS.md.
const key = stripeTestKey(process.env);
const rounds = drillRounds(process.env);
const origin = stripeOrigin(process.env);
const ROUND_TIMEOUT_MS = 150_000;
// Room for clock skew between this machine and Stripe when listing what a round created.
const SKEW_S = 600;

const counts: { stripe: RoundCount[]; ignoring: RoundCount[] } = { stripe: [], ignoring: [] };
let receiver: NoDedupeReceiver | undefined;
let drill: DrillStack | undefined;

beforeAll(async () => {
  receiver = await startNoDedupeReceiver();
  drill = await startDrillStack({
    ssrfAllowlist: [
      receiver.hostPort,
      ...(origin.startsWith('http://') ? [new URL(origin).host] : []),
    ].join(','),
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
    const out = {
      req: 'REQ-483',
      date: new Date().toISOString(),
      commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      // A drill on uncommitted code can't stand as a release's number (REQ-484).
      dirty: execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim() !== '',
      node: process.version,
      rounds,
      stripe_origin: origin,
      stripe: { kills: counts.stripe.length, duplicates: duplicates(counts.stripe) },
      ignores_key: { kills: counts.ignoring.length, duplicates: duplicates(counts.ignoring) },
    };
    const text = `${JSON.stringify(out, null, 2)}\n`;
    const path = process.env['RELAY_DRILL_OUT'];
    if (path !== undefined && path !== '') writeFileSync(path, text);
    process.stdout.write(text);
  } finally {
    try {
      await receiver?.close();
    } finally {
      await drill?.stop();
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
        const { runId, sentKey, crash, run } = await drill.killAfterFirstCall('wf_stripe_customer');
        const made = createdIds(before, await customerIdsSince(origin, key, since));
        // Clean up before asserting, so a failed round leaves the sandbox as it found it.
        for (const id of made) await deleteCustomer(origin, key, id);
        counts.stripe.push({ sends: 2, effects: made.length });

        expect(crash).toEqual({ code: null, signal: 'SIGKILL' });
        expect(sentKey).toBe(`${runId}:1`);
        expect(run.status).toBe('succeeded');
        expect(made).toHaveLength(1);
        // Stripe answered the repeat with the first customer, so the run records that one.
        expect(run.steps.find((s) => s.node_id === 'act')?.output).toMatchObject({
          body: { id: made[0] },
        });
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
        counts.ignoring.push({ sends: mine.length, effects: mine.length });

        expect(crash).toEqual({ code: null, signal: 'SIGKILL' });
        expect(run.status).toBe('succeeded');
        expect(mine.map((e) => e.key)).toEqual([`${runId}:1`, `${runId}:1`]);
      }
    },
    rounds * ROUND_TIMEOUT_MS,
  );
});
