import type { StepResult } from '@relay/engine';
import type { BudgetShortfall, HoldRequest, PlanShortfall } from '@relay/db';

/** The worker's AI settings a hold is priced from (REQ-417). */
export interface AiBudgetHolds {
  /** The model the attempt's calls ask for, priced from ai_prices: AI_MODEL or the node's choice. */
  readonly model: string;
  /** AI_MAX_TOKENS: the most a call can answer with. */
  readonly maxTokens: number;
  /** AI_TIMEOUT_MS: how long one call can take. */
  readonly timeoutMs: number;
}

// Characters per token, as Prism-lite estimates a prompt before it has the provider's count.
const CHARS_PER_TOKEN = 3;
// The system message around the schema is a few fixed lines; this is several times their length.
const WRAPPER_CHARS = 1_000;
// The repair message lists at most 20 validation errors. Each can quote the schema keyword it
// broke (an enum, a pattern), so each is bounded by the schema's length plus its own words.
const REPAIR_ERRORS = 20;
const ERROR_CHARS = 200;

const tokens = (chars: number): number => Math.ceil(chars / CHARS_PER_TOKEN);

/**
 * The most one ai step attempt can be billed for: the first call, then the repair call, which
 * resends the first call's messages with the model's reply (at most maxTokens) and the errors.
 * Priced later at the model's price in force, so a model with no price holds nothing; a routed
 * attempt at the dearest model priced, since its route can send it to any (D-2673).
 */
export function attemptHold(
  input: Readonly<Record<string, unknown>>,
  settings: AiBudgetHolds,
  leaseMs: number,
  at: { readonly stepSeq: number; readonly attempt: number; readonly routed: boolean },
): HoldRequest {
  const prompt = typeof input['prompt'] === 'string' ? input['prompt'] : '';
  const schema = JSON.stringify(input['output_schema'] ?? null);
  const first = tokens(prompt.length + schema.length + WRAPPER_CHARS);
  const repair = first + settings.maxTokens + tokens(REPAIR_ERRORS * (schema.length + ERROR_CHARS));
  return {
    stepSeq: at.stepSeq,
    attempt: at.attempt,
    model: settings.model,
    routed: at.routed,
    promptTokens: first + repair,
    completionTokens: 2 * settings.maxTokens,
    // Both calls at their timeout, plus a lease: by then the attempt has committed or its worker
    // has lost the run, and a reclaim holds again under a new attempt.
    ttlMs: 2 * settings.timeoutMs + leaseMs,
  };
}

/** `1234567` micro-dollars as `$1.234567`. */
export function usd(micros: string): string {
  const n = BigInt(micros);
  const whole = n / 1_000_000n;
  const frac = (n % 1_000_000n).toString().padStart(6, '0');
  return `$${whole.toString()}.${frac}`;
}

function budgetName(s: BudgetShortfall): string {
  if (s.scope === 'workspace') return "the workspace's monthly AI budget";
  if (s.scope === 'workflow') return `the monthly AI budget of workflow ${s.workflowId}`;
  return s.workflowId === ''
    ? 'the AI cap on each run'
    : `the AI cap on each run of workflow ${s.workflowId}`;
}

/** The step's result when its hold doesn't fit: permanent, before any model call. */
export function budgetExceeded(s: BudgetShortfall): StepResult {
  const left = BigInt(s.limitMicros) - BigInt(s.spentMicros) - BigInt(s.heldMicros);
  return {
    kind: 'failed',
    class: 'permanent',
    error: {
      code: 'ai_budget_exceeded',
      message: `${budgetName(s)} is ${usd(s.limitMicros)}: ${usd(s.spentMicros)} spent and ${usd(
        s.heldMicros,
      )} held by steps running now leave ${usd((left > 0n ? left : 0n).toString())}, and this step can cost up to ${usd(
        s.holdMicros,
      )}`,
    },
  };
}

/**
 * The step's result when the org plan's AI spend limit has no room (REQ-752): permanent, so it
 * is never retried, and before any model call.
 */
export function planLimitReached(s: PlanShortfall): StepResult {
  const left = BigInt(s.limitMicros) - BigInt(s.spentMicros) - BigInt(s.heldMicros);
  return {
    kind: 'failed',
    class: 'permanent',
    error: {
      code: 'plan_limit_reached',
      message: `the org's plan allows ${usd(s.limitMicros)} of AI spend a month (plan.limits.ai_spend_micros_per_month): ${usd(
        s.spentMicros,
      )} spent and ${usd(s.heldMicros)} held by steps running now leave ${usd(
        (left > 0n ? left : 0n).toString(),
      )}, and this step can cost up to ${usd(s.holdMicros)}; the limit resets with the next UTC month, or move to a larger plan`,
    },
  };
}

/**
 * The step's result when the org plan's stored AI spend limit isn't a whole number (REQ-752):
 * permanent, as retrying reads the same value, and before any model call.
 */
export function planLimitUnreadable(): StepResult {
  return {
    kind: 'failed',
    class: 'permanent',
    error: {
      code: 'plan_limit_unreadable',
      message:
        "the org's plan has an ai_spend_micros_per_month that isn't a whole number of micro-dollars (plan.limits.ai_spend_micros_per_month), so the step can't be shown to fit; the platform operator must correct the plan",
    },
  };
}
