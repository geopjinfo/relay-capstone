import { randomUUID } from 'node:crypto';
import { addCheckFirst } from '@relay/contract';
import type { DrillRun, DrillStack, KillDrillResult } from '../../e2e/support/kill-drill.js';
import type { LossyRelay } from './lossy-relay.js';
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

/**
 * Stores the vendor's token as a bearer connection and publishes its one-step workflow. `via`
 * also lets the connection reach the lossy relay that part two sends through.
 */
export async function prepareVendor(
  drill: Pick<DrillStack, 'api' | 'publishOneStep'>,
  vendor: Vendor,
  via?: string,
): Promise<void> {
  const put = await drill.api('PUT', `/connections/${CONNECTION(vendor.name)}`, {
    type: 'bearer',
    config: {},
    secrets: { token: vendor.token },
    allowed_origins: via === undefined ? [vendor.origin] : [vendor.origin, via],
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
  lostAnswer: readonly Record<string, unknown>[] = [],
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
    // Every lost-answer line counts; a run with vendors but no lines didn't do part two.
    complete:
      ran.length > 0 &&
      ran.every((l) => l['complete'] === true) &&
      lostAnswer.length > 0 &&
      lostAnswer.every((l) => l['complete'] === true),
    vendors: lines,
    lost_answer: lostAnswer,
  };
}

// Part two (D-1731): the send lands but its answer is lost, through the lossy relay. Two ways to
// meet that: the default retry, which sends again, and a check-before-send workflow whose send
// gets one attempt, so the run fails and recovery restarts it at the lookup (REQ-481 part two).
export type LostAnswerMode = 'retried' | 'checked_first';
export const LOST_ANSWER_MODES: readonly LostAnswerMode[] = ['retried', 'checked_first'];
export const lostAnswerWorkflowId = (name: VendorName, mode: LostAnswerMode): string =>
  `wf_drill_${name}_${mode}`;
// The lookup reads "since the round began" less this much room for clock skew, and each round
// first waits as long, so the last round's sends are older than the lookup reads. Clean-up waits
// until the vendor's rounds are all done: closing a GitHub issue moves its `updated_at`, which
// GitHub's `since` reads. Clocks off by more than this need syncing (NTP) first.
export const LOOKUP_SKEW_MS = 5_000;

/** Publishes both lost-answer workflows the vendor supports, sending through `via`. */
export async function prepareLostAnswer(
  drill: Pick<DrillStack, 'api' | 'publish'>,
  vendor: Vendor,
  via: string,
): Promise<LostAnswerMode[]> {
  const connection = CONNECTION(vendor.name);
  const node = vendor.node(connection, via);
  const params = node['params'];
  const send = {
    id: 'act',
    type: String(node['type']),
    params:
      typeof params === 'object' && params !== null
        ? Object.fromEntries(Object.entries(params))
        : {},
    next: null,
  };
  await drill.publish(lostAnswerWorkflowId(vendor.name, 'retried'), 'act', [send]);
  const lookup = vendor.lookup(connection, via);
  if (lookup === undefined) return ['retried'];
  const checked = addCheckFirst({ entry: 'act', nodes: [send] }, 'act', lookup);
  if (!checked.ok) throw new Error(`check-first refused: ${checked.reason}`);
  const id = lostAnswerWorkflowId(vendor.name, 'checked_first');
  await drill.publish(id, checked.definition.entry, checked.definition.nodes);
  // One attempt: a lost answer fails the run instead of sending again.
  const policy = await drill.api('PUT', `/workflows/${id}/retry-policies/act`, {
    version: 0,
    max_attempts: 1,
    base_ms: 100,
    cap_ms: 100,
    retry_on: [],
  });
  if (policy.status !== 200 && policy.status !== 201) {
    throw new Error(`retry policy answered ${String(policy.status)}: ${await policy.text()}`);
  }
  return ['retried', 'checked_first'];
}

export interface LostAnswerRound extends RoundCount {
  /** The run that met the lost answer, and the recovery child when the mode recovers. */
  readonly runs: readonly DrillRun[];
  readonly lost: number;
  readonly made: readonly string[];
}

export async function lostAnswerRound(
  drill: Pick<DrillStack, 'runToEnd' | 'recoverToEnd'>,
  relay: Pick<LossyRelay, 'loseNextAnswers' | 'lost'>,
  vendor: Vendor,
  mode: LostAnswerMode,
  /** What the round made goes here, also when it throws; the caller cleans up after all rounds. */
  leftovers: string[],
  settleMs = SETTLE_MS,
  skewMs = LOOKUP_SKEW_MS,
): Promise<LostAnswerRound> {
  // Twice the skew: once so the last round's sends are older than this round's window when the
  // vendor's clock runs behind ours, once more for when it runs ahead.
  await new Promise((r) => setTimeout(r, 2 * skewMs));
  const tag = `relay-drill-${randomUUID().slice(0, 8)}`;
  const sinceMs = Date.now() - skewMs;
  const input = {
    tag,
    since: (sinceMs / 1000).toFixed(6),
    since_iso: new Date(sinceMs).toISOString(),
  };
  const lostBefore = relay.lost();
  const errors: unknown[] = [];
  const runs: DrillRun[] = [];
  relay.loseNextAnswers(1);
  try {
    const first = await drill.runToEnd(lostAnswerWorkflowId(vendor.name, mode), input);
    runs.push(first);
    if (mode === 'checked_first' && first.status === 'failed') {
      runs.push(await drill.recoverToEnd(first.run_id));
    }
  } catch (err) {
    errors.push(err);
  } finally {
    relay.loseNextAnswers(0);
  }
  let made: string[] = [];
  try {
    const once = await vendor.effects(tag, sinceMs - SKEW_MS);
    await new Promise((r) => setTimeout(r, settleMs));
    const twice = await vendor.effects(tag, sinceMs - SKEW_MS).catch((err: unknown) => {
      errors.push(err);
      return once;
    });
    made = twice.length >= once.length ? twice : once;
  } catch (err) {
    errors.push(err);
  }
  leftovers.push(...made);
  if (errors.length > 0) {
    const [first] = errors;
    throw first instanceof Error ? first : new Error(`${vendor.name} round failed`);
  }
  const lost = relay.lost() - lostBefore;
  const last = runs.at(-1);
  // Sound when the answer was lost, the last run succeeded, and in checked_first mode the first
  // run failed and was recovered.
  const shaped =
    mode === 'retried' ? runs.length === 1 : runs.length === 2 && runs[0]?.status === 'failed';
  return {
    runs,
    lost,
    made,
    effects: made.length,
    ok: lost === 1 && last?.status === 'succeeded' && shaped && made.length > 0,
  };
}

/**
 * One vendor's lost-answer lines in RELAY_DRILL_OUT, one per mode it supports; a mode that never
 * ran still gets a line, with no rounds, so it can't drop out of `complete`.
 */
export function lostAnswerLines(
  vendor: Vendor,
  rounds: number,
  modes: readonly LostAnswerMode[],
  counts: ReadonlyMap<LostAnswerMode, readonly RoundCount[]>,
  failure?: string,
): Record<string, unknown>[] {
  return modes
    .map((mode) => [mode, counts.get(mode) ?? []] as const)
    .map(([mode, mine]) => ({
      vendor: vendor.name,
      mode,
      rounds: mine.length,
      effects: mine.reduce((sum, r) => sum + r.effects, 0),
      duplicates: duplicates(mine),
      complete: failure === undefined && mine.length === rounds && mine.every((r) => r.ok),
      ...(failure === undefined ? {} : { failure }),
    }));
}
