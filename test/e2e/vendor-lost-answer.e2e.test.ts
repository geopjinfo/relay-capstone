import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOCK_WAIT_MS } from '../harness/mock-world.js';
import { startLossyRelay, type LossyRelay } from '../drills/support/lossy-relay.js';
import { startVendorStandIn, type VendorStandIn } from '../drills/support/vendor-stand-in.js';
import {
  lostAnswerRound,
  prepareLostAnswer,
  prepareVendor,
  type LostAnswerMode,
} from '../drills/support/vendor-round.js';
import { isSkipped, vendors, type Vendor } from '../drills/support/vendors.js';
import { STACK_STOP_MS } from './support/in-process-stack.js';
import { startDrillStack, type DrillStack } from './support/kill-drill.js';

// REQ-592 part two on every PR, against the stand-ins behind the lossy relay: a send lands and its
// answer is lost. The default retry sends again; a check-before-send workflow whose send gets one
// attempt fails instead, and recovery restarts it at the lookup, which finds the send and skips it.
const ROUND_TIMEOUT_MS = 120_000;

let standIn: VendorStandIn | undefined;
let relay: LossyRelay | undefined;
let drill: DrillStack | undefined;
const modes = new Map<string, LostAnswerMode[]>();
let ready: Vendor[] = [];

beforeAll(async () => {
  standIn = await startVendorStandIn('stand-in-token');
  relay = await startLossyRelay(standIn.origin);
  ready = vendors({ RELAY_DRILL_TARGET: 'stand-in' }, standIn.origin).filter(
    (v): v is Vendor => !isSkipped(v),
  );
  drill = await startDrillStack({ ssrfAllowlist: `${standIn.hostPort},${relay.hostPort}` });
  for (const v of ready) {
    await prepareVendor(drill, v, relay.origin);
    modes.set(v.name, await prepareLostAnswer(drill, v, relay.origin));
  }
}, LOCK_WAIT_MS + 60_000);

afterAll(async () => {
  try {
    for (const v of ready) await v.cleanup(made.get(v.name) ?? []).catch(() => undefined);
    await drill?.stop();
  } finally {
    await relay?.close();
    await standIn?.close();
  }
}, STACK_STOP_MS + 20_000);

// What the rounds made, cleaned up once in afterAll, as the manual drill does after a vendor's
// last round.
const made = new Map<string, string[]>();
const leftovers = (name: string): string[] => {
  const list = made.get(name) ?? [];
  made.set(name, list);
  return list;
};

const vendor = (name: string): Vendor => {
  const v = ready.find((r) => r.name === name);
  if (v === undefined) throw new Error(`${name} not ready`);
  return v;
};

const started = (): { drill: DrillStack; relay: LossyRelay } => {
  if (drill === undefined || relay === undefined) throw new Error('not started');
  return { drill, relay };
};

describe(
  'vendor lost-answer drill against stand-ins (REQ-592)',
  { timeout: ROUND_TIMEOUT_MS },
  () => {
    it('REQ-592: only Slack and GitHub get the check-before-send drill; Resend has no lookup for one send', () => {
      expect(Object.fromEntries(modes)).toEqual({
        resend: ['retried'],
        slack: ['retried', 'checked_first'],
        github: ['retried', 'checked_first'],
      });
    });

    it('REQ-592: a lost answer and the default retry send again: Resend dedupes on the key, Slack and GitHub act twice', async () => {
      const { drill: d, relay: r } = started();
      const counts: Record<string, number> = {};
      for (const name of ['resend', 'slack', 'github']) {
        const round = await lostAnswerRound(d, r, vendor(name), 'retried', leftovers(name), 0, 0);
        expect(round.lost, name).toBe(1);
        expect(
          round.runs.map((run) => run.status),
          name,
        ).toEqual(['succeeded']);
        expect(round.ok, name).toBe(true);
        counts[name] = round.effects;
      }
      expect(counts).toEqual({ resend: 1, slack: 2, github: 2 });
    });

    it('REQ-592: a lost answer on a checked-first send with one attempt fails the run, and recovery finds the send instead of repeating it', async () => {
      const { drill: d, relay: r } = started();
      for (const name of ['slack', 'github']) {
        const round = await lostAnswerRound(
          d,
          r,
          vendor(name),
          'checked_first',
          leftovers(name),
          0,
          2_000,
        );
        expect(
          round.runs.map((run) => run.status),
          name,
        ).toEqual(['failed', 'succeeded']);
        const [failed, child] = round.runs;
        expect(failed?.steps.at(-1), name).toMatchObject({
          node_id: 'act',
          status: 'failed',
          error: { code: 'upstream_network' },
        });
        // The child restarted at the lookup, which found the send, so the check skipped it.
        expect(
          child?.steps.map((s) => s.node_id),
          name,
        ).toEqual(['act_lookup', 'act_check']);
        expect(round.effects, name).toBe(1);
        expect(round.ok, name).toBe(true);
      }
    });
  },
);
