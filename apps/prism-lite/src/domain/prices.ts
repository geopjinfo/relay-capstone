import type { Target } from './aliases.js';

/** Micro-dollars per million tokens. Illustrative local numbers for the mocks, not real prices. */
export interface Price {
  readonly inputPerMillion: bigint;
  readonly outputPerMillion: bigint;
}

export const PRICES: Readonly<Record<string, Price>> = {
  'alpha-small': { inputPerMillion: 150_000n, outputPerMillion: 600_000n },
  'alpha-large': { inputPerMillion: 2_500_000n, outputPerMillion: 10_000_000n },
  'beta-small': { inputPerMillion: 200_000n, outputPerMillion: 800_000n },
  'beta-large': { inputPerMillion: 3_000_000n, outputPerMillion: 12_000_000n },
};

const MILLION = 1_000_000n;

/** Cost in micro-dollars, rounded up so a call never costs less than it used. */
export function costMicros(
  model: string,
  promptTokens: number,
  completionTokens: number,
  prices: Readonly<Record<string, Price>> = PRICES,
  price?: Price,
): bigint {
  const p = price ?? (Object.hasOwn(prices, model) ? prices[model] : undefined);
  if (p === undefined) throw new Error(`no price for ${model}`);
  const total =
    BigInt(promptTokens) * p.inputPerMillion + BigInt(completionTokens) * p.outputPerMillion;
  return (total + MILLION - 1n) / MILLION;
}

/** The most a call on this chain can cost: every target priced, the dearest one taken. */
export function holdMicros(
  chain: readonly Target[],
  promptTokens: number,
  maxTokens: number,
  prices: Readonly<Record<string, Price>> = PRICES,
): bigint {
  return chain.reduce((max, t) => {
    const c = costMicros(t.model, promptTokens, maxTokens, prices, t.price);
    return c > max ? c : max;
  }, 0n);
}

/** `123456` micro-dollars as `"0.123456"`, for the x-prism-cost-usd header. */
export function formatUsd(micros: bigint): string {
  const whole = micros / MILLION;
  const frac = (micros % MILLION).toString().padStart(6, '0');
  return `${whole.toString()}.${frac}`;
}

/** A generous token estimate before the call: a token per three characters, at least one. */
export function estimatePromptTokens(messages: readonly { readonly content: string }[]): number {
  const chars = messages.reduce((n, m) => n + m.content.length, 0);
  return Math.max(1, Math.ceil(chars / 3));
}

/** Allow one token per UTF-8 byte plus room for each role, message framing and reply priming. */
export function reserveProviderPromptTokens(
  messages: readonly { readonly content: string }[],
): number {
  return messages.reduce((tokens, { content }) => tokens + Buffer.byteLength(content) + 16, 16);
}
