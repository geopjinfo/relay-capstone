import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOCK_WAIT_MS } from '../harness/mock-world.js';
import { STACK_STOP_MS } from '../e2e/support/in-process-stack.js';
import { startDrillStack, type DrillStack } from '../e2e/support/kill-drill.js';
import { drillRounds, type RoundCount } from './support/stripe.js';
import { startVendorStandIn, type VendorStandIn } from './support/vendor-stand-in.js';
import { drillReport, prepareVendor, vendorRound } from './support/vendor-round.js';
import { isSkipped, vendors, type Skipped, type Vendor } from './support/vendors.js';

// REQ-592, run by hand with `pnpm drill:vendors`, never in CI: keys stay in local env (D-PROOF).
// Each round sends once through a one-step workflow, kills the worker with SIGKILL right after
// the send landed, and lets another worker resume the step with the same key. Resend honours
// Idempotency-Key, so a round makes one email; Slack and GitHub take no key, so a round makes
// two, check-before-send or not: a resumed send doesn't re-run its lookup (D-1542). A vendor
// whose env is missing is skipped and says so in the report; RELAY_DRILL_TARGET=stand-in runs
// every vendor against loopback stand-ins instead.
const rounds = drillRounds(process.env);
const ROUND_TIMEOUT_MS = 180_000;

let standIn: VendorStandIn | undefined;
let drill: DrillStack | undefined;
let planned: (Vendor | Skipped)[] = [];
const counts = new Map<string, RoundCount[]>();
// A vendor that fails stops only its own rounds; the others still run and report.
const failures = new Map<string, string>();

const git = (...args: string[]): string => execFileSync('git', args, { encoding: 'utf8' }).trim();
const ready = (): Vendor[] => planned.filter((v): v is Vendor => !isSkipped(v));

beforeAll(async () => {
  standIn = await startVendorStandIn('stand-in-token');
  planned = vendors(process.env, standIn.origin);
  for (const v of planned)
    if (isSkipped(v)) process.stdout.write(`skipped ${v.name}: ${v.skipped}\n`);
  if (ready().length === 0) return;
  drill = await startDrillStack({ ssrfAllowlist: standIn.hostPort });
  for (const v of ready()) await prepareVendor(drill, v);
}, LOCK_WAIT_MS + 60_000);

afterAll(async () => {
  try {
    const report = drillReport(
      {
        req: 'REQ-592',
        date: new Date().toISOString(),
        commit: git('rev-parse', 'HEAD'),
        // A drill on uncommitted code can't stand as a release's number (REQ-484).
        dirty: git('status', '--porcelain') !== '',
        node: process.version,
      },
      planned,
      rounds,
      counts,
      failures,
    );
    const text = `${JSON.stringify(report, null, 2)}\n`;
    const path = process.env['RELAY_DRILL_OUT'];
    if (path !== undefined && path !== '') writeFileSync(path, text);
    process.stdout.write(text);
  } finally {
    try {
      await drill?.stop();
    } finally {
      await standIn?.close();
    }
  }
}, STACK_STOP_MS + 20_000);

describe('vendor duplicate drills (REQ-592)', () => {
  it(
    'REQ-592: under kill -9 at the send, a vendor that honours the key acts once and one that takes no key acts twice',
    async () => {
      if (ready().length === 0) {
        // Nothing to drill is not a pass to publish: the report lists every vendor as skipped.
        expect(planned.every(isSkipped)).toBe(true);
        return;
      }
      if (drill === undefined) throw new Error('drill not started');
      for (const vendor of ready()) {
        const mine: RoundCount[] = [];
        counts.set(vendor.name, mine);
        try {
          for (let i = 0; i < rounds; i += 1) {
            const round = await vendorRound(drill, vendor);
            // Counted before asserting, so a round that surprises still reports its number.
            mine.push({ effects: round.effects, ok: round.ok });
            expect.soft(round.result.crash, vendor.name).toEqual({ code: null, signal: 'SIGKILL' });
            expect.soft(round.result.run.status, vendor.name).toBe('succeeded');
            expect.soft(round.made, vendor.name).toHaveLength(vendor.honoursKey ? 1 : 2);
          }
        } catch (err) {
          failures.set(vendor.name, err instanceof Error ? err.message : String(err));
        }
      }
      expect(Object.fromEntries(failures)).toEqual({});
    },
    3 * rounds * ROUND_TIMEOUT_MS,
  );
});
