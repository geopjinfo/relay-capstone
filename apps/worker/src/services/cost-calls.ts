import type { StepResult } from '@relay/engine';
import type { LedgerCall } from '@relay/db';

// The gateway's charge first: on a cache hit it charges nothing but passes the stored body, with
// its old `usage.cost`, through unchanged (REQ-280). Then OpenRouter's `usage.cost` (REQ-288).
const COST_KEYS = ['x-prism-cost-usd', 'usage_cost_usd'] as const;

// A plain dollar decimal under $10,000 with at most 12 places: what both sources send. Anything
// else is a reply we can't trust to price a call, so the price table prices it instead.
const USD = /^(\d{1,4})(?:\.(\d{1,12}))?$/;

/** Dollars as micro-dollars, rounded up so a call never costs less than it used. */
export function usdToMicros(value: string): bigint | null {
  const m = USD.exec(value);
  if (m === null) return null;
  const whole = BigInt(m[1] ?? '0');
  const frac = (m[2] ?? '').padEnd(12, '0');
  const micros = BigInt(frac.slice(0, 6));
  const rest = BigInt(frac.slice(6));
  return whole * 1_000_000n + micros + (rest > 0n ? 1n : 0n);
}

/** The cost the provider or gateway put on the call, or null to price it from the table. */
export function providerCostMicros(
  meta: Readonly<Record<string, string>> | undefined,
): bigint | null {
  if (meta === undefined) return null;
  for (const key of COST_KEYS) {
    const value = Object.hasOwn(meta, key) ? meta[key] : undefined;
    if (value === undefined) continue;
    const micros = usdToMicros(value);
    if (micros !== null) return micros;
  }
  return null;
}

// The column's cap: a provider names the model, and a long name must not fail the checkpoint.
function modelName(value: string, fallback: string): string {
  const name = value.length > 0 ? value : fallback.length > 0 ? fallback : 'unknown';
  return Array.from(name).slice(0, 200).join('');
}

/** This attempt's model calls as ledger rows; a step that called no model gives none. */
export function ledgerCalls(
  step: { readonly stepSeq: number; readonly nodeId: string },
  attempt: number,
  result: StepResult,
  /** Multi mode: the calls ran on the operator's key, which the org's plan granted (REQ-754). */
  operatorKey = false,
): LedgerCall[] {
  const attempts =
    result.kind === 'succeeded' || result.kind === 'failed' || result.kind === 'wait_approval'
      ? (result.attempts ?? [])
      : [];
  const calls: LedgerCall[] = [];
  for (const a of attempts) {
    if (a.kind !== 'ai_call') continue;
    calls.push({
      stepSeq: step.stepSeq,
      attempt,
      callNo: a.call,
      nodeId: step.nodeId,
      modelRequested: modelName(a.modelRequested, 'unknown'),
      modelReturned: modelName(a.modelReturned, a.modelRequested),
      promptTokens: a.tokens.prompt,
      completionTokens: a.tokens.completion,
      providerCostMicros: providerCostMicros(a.meta),
      ...(a.meta?.['x-prism-cache'] === 'hit' ? { cacheHit: true } : {}),
      ...(operatorKey ? { operatorKey: true } : {}),
    });
  }
  return calls;
}
