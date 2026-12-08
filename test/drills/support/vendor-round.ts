import { randomUUID } from 'node:crypto';
import type { DrillStack, KillDrillResult } from '../../e2e/support/kill-drill.js';
import { duplicates, type RoundCount } from './stripe.js';
import type { Skipped, Vendor, VendorName } from './vendors.js';

// One REQ-592 round: trigger the vendor's one-step workflow with a fresh tag, kill the worker
// right after the send landed, let another worker finish the run, then count on the vendor's own
// API what that tag made. Shared by the manual drill and the stand-in e2e test.
// Room for clock skew between this machine and the vendor when reading "since".
const SKEW_MS = 600_000;
// A vendor's list can trail its write by a moment; read twice and keep the larger count.
const SETTLE_MS = 3_000;

export const drillWorkflowId = (name: VendorName): string => `wf_drill_${name}`;
export const CONNECTION = (name: VendorName): string => `drill_${name}`;

/** Stores the vendor's token as a bearer connection and publishes its one-step workflow. */
export async function prepareVendor(drill: DrillStack, vendor: Vendor): Promise<void> {
  const put = await drill.api('PUT', `/connections/${CONNECTION(vendor.name)}`, {
    type: 'bearer',
    config: {},
    secrets: { token: vendor.token },
    allowed_origins: [vendor.origin],
  });
  if (put.status !== 201) {
    throw new Error(
      `${vendor.name} connection answered ${String(put.status)}: ${await put.text()}`,
    );
  }
  await drill.publishOneStep(drillWorkflowId(vendor.name), vendor.node(CONNECTION(vendor.name)));
}

export interface VendorRound extends RoundCount {
  readonly result: KillDrillResult;
  readonly made: readonly string[];
}

type RoundDrill = Pick<DrillStack, 'killAfterFirstCall'>;

export async function vendorRound(
  drill: RoundDrill,
  vendor: Vendor,
  settleMs = SETTLE_MS,
): Promise<VendorRound> {
  const tag = `relay-drill-${randomUUID().slice(0, 8)}`;
  const since = Date.now() - SKEW_MS;
  // Even when the round throws, what it made is counted and cleaned up, and the first error
  // is the one reported.
  const errors: unknown[] = [];
  let result: KillDrillResult | undefined;
  let made: string[] = [];
  try {
    result = await drill.killAfterFirstCall(drillWorkflowId(vendor.name), { tag });
  } catch (err) {
    errors.push(err);
  }
  try {
    const first = await vendor.effects(tag, since);
    await new Promise((r) => setTimeout(r, settleMs));
    const second = await vendor.effects(tag, since).catch((err: unknown) => {
      errors.push(err);
      return first;
    });
    made = second.length >= first.length ? second : first;
  } catch (err) {
    errors.push(err);
  }
  try {
    await vendor.cleanup(made);
  } catch (err) {
    errors.push(err);
  }
  if (errors.length > 0 || result === undefined) {
    const [first] = errors;
    throw first instanceof Error ? first : new Error(`${vendor.name} round failed`);
  }
  return {
    result,
    made,
    effects: made.length,
    ok: result.crash.signal === 'SIGKILL' && result.run.status === 'succeeded' && made.length > 0,
  };
}

/** One vendor's line in RELAY_DRILL_OUT. */
export function vendorLine(
  vendor: Vendor | Skipped,
  rounds: number,
  counts: readonly RoundCount[],
): Record<string, unknown> {
  if ('skipped' in vendor) return { vendor: vendor.name, skipped: vendor.skipped };
  return {
    vendor: vendor.name,
    target: vendor.target,
    honours_idempotency_key: vendor.honoursKey,
    kills: counts.length,
    effects: counts.reduce((sum, r) => sum + r.effects, 0),
    duplicates: duplicates(counts),
    complete: counts.length === rounds && counts.every((r) => r.ok),
  };
}

/**
 * The whole RELAY_DRILL_OUT report. `complete` holds when at least one vendor ran and every
 * vendor that ran held each round; a skipped vendor is listed, not counted against it (D-1730).
 */
export function drillReport(
  base: Readonly<Record<string, unknown>>,
  planned: readonly (Vendor | Skipped)[],
  rounds: number,
  counts: ReadonlyMap<string, readonly RoundCount[]>,
  failures: ReadonlyMap<string, string> = new Map(),
): Record<string, unknown> {
  const lines = planned.map((v) => {
    const line = vendorLine(v, rounds, counts.get(v.name) ?? []);
    const failure = failures.get(v.name);
    return failure === undefined ? line : { ...line, complete: false, failure };
  });
  const ran = lines.filter((l) => !('skipped' in l));
  return {
    ...base,
    rounds,
    complete: ran.length > 0 && ran.every((l) => l['complete'] === true),
    vendors: lines,
  };
}
