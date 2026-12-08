import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOCK_WAIT_MS } from '../harness/mock-world.js';
import { startVendorStandIn, type VendorStandIn } from '../drills/support/vendor-stand-in.js';
import { prepareVendor, vendorRound } from '../drills/support/vendor-round.js';
import { isSkipped, vendors, type Vendor } from '../drills/support/vendors.js';
import { STACK_STOP_MS } from './support/in-process-stack.js';
import { startDrillStack, type DrillStack } from './support/kill-drill.js';

// REQ-592 on every PR, against the loopback stand-ins: the same workflow nodes, rounds and
// counting the manual vendor drill runs live, so the drill can't rot between releases. It proves
// the drill and Relay's side of each send, never the vendors.
const DRILL_TIMEOUT_MS = 180_000;

let standIn: VendorStandIn | undefined;
let drill: DrillStack | undefined;
let ready: Vendor[] = [];

beforeAll(async () => {
  standIn = await startVendorStandIn('stand-in-token');
  ready = vendors({ RELAY_DRILL_TARGET: 'stand-in' }, standIn.origin).filter(
    (v): v is Vendor => !isSkipped(v),
  );
  drill = await startDrillStack({ ssrfAllowlist: standIn.hostPort });
  for (const v of ready) await prepareVendor(drill, v);
}, LOCK_WAIT_MS + 60_000);

afterAll(async () => {
  try {
    await standIn?.close();
  } finally {
    await drill?.stop();
  }
}, STACK_STOP_MS + 20_000);

describe(
  'vendor duplicate drill against stand-ins (REQ-592)',
  { timeout: DRILL_TIMEOUT_MS },
  () => {
    it('REQ-592: the drill covers Resend, Slack and GitHub, and a missing key skips a live vendor with the env it needs', () => {
      expect(ready.map((v) => v.name)).toEqual(['resend', 'slack', 'github']);
      const live = vendors({}, 'http://unused.test');
      expect(live.map((v) => (isSkipped(v) ? v.skipped : 'ready'))).toEqual([
        'set RESEND_TEST_KEY (a Resend sandbox key)',
        'set SLACK_TEST_BOT_TOKEN (xoxb- bot token of a test workspace) and SLACK_TEST_CHANNEL',
        'set GITHUB_DRILL_TOKEN (issues: write on a test repo) and GITHUB_DRILL_REPO (owner/name)',
      ]);
    });

    it('REQ-592: Resend, which honours Idempotency-Key, makes one email per kill -9 at the send', async () => {
      const vendor = ready.find((v) => v.name === 'resend');
      if (drill === undefined || vendor === undefined || standIn === undefined)
        throw new Error('not started');
      const before = standIn.posts().resend;
      const round = await vendorRound(drill, vendor);
      expect(round.result.crash).toEqual({ code: null, signal: 'SIGKILL' });
      expect(round.result.run.status).toBe('succeeded');
      // Two sends reached Resend with one key, and it made one email.
      expect(standIn.posts().resend - before).toBe(2);
      expect(round.made).toHaveLength(1);
    });

    for (const name of ['slack', 'github'] as const) {
      it(`REQ-592: ${name}, which takes no key, makes two per kill -9 at the send`, async () => {
        const vendor = ready.find((v) => v.name === name);
        if (drill === undefined || vendor === undefined) throw new Error('not started');
        const round = await vendorRound(drill, vendor);
        expect(round.result.crash).toEqual({ code: null, signal: 'SIGKILL' });
        expect(round.result.run.status).toBe('succeeded');
        expect(round.made).toHaveLength(2);
      });
    }
  },
);
