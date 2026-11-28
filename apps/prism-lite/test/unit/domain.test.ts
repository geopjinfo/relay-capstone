import { describe, expect, it } from 'vitest';
import { ALIASES, chainFor } from '../../src/domain/aliases.js';
import { PRISM_ERRORS, PrismError } from '../../src/domain/errors.js';
import { hashKey } from '../../src/domain/keys.js';
import {
  costMicros,
  estimatePromptTokens,
  formatUsd,
  holdMicros,
  PRICES,
} from '../../src/domain/prices.js';

describe('prices', () => {
  it('REQ-126: prices a call in micro-dollars, rounding a fraction up', () => {
    // 1000 * 150_000 + 500 * 600_000 = 450_000_000, so exactly 450 micros.
    expect(costMicros('alpha-small', 1_000, 500)).toBe(450n);
    // One prompt token on alpha-small is 0.15 micros, charged as 1.
    expect(costMicros('alpha-small', 1, 0)).toBe(1n);
    expect(costMicros('alpha-small', 0, 0)).toBe(0n);
  });

  it('REQ-126: refuses a model with no price rather than charging nothing', () => {
    expect(() => costMicros('gpt-unknown', 1, 1)).toThrow(/no price/);
  });

  it('REQ-123: holds the dearest target of the chain at max_tokens', () => {
    const chain = chainFor('smart') ?? [];
    expect(holdMicros(chain, 100, 1_000)).toBe(costMicros('beta-large', 100, 1_000));
    expect(holdMicros(chain, 100, 1_000)).toBeGreaterThan(costMicros('alpha-large', 100, 1_000));
  });

  it('REQ-129: formats micro-dollars as USD with six decimals', () => {
    expect(formatUsd(0n)).toBe('0.000000');
    expect(formatUsd(450n)).toBe('0.000450');
    expect(formatUsd(12_345_678n)).toBe('12.345678');
  });

  it('REQ-123: estimates at least one token, a token per three characters', () => {
    expect(estimatePromptTokens([{ content: '' }])).toBe(1);
    expect(estimatePromptTokens([{ content: 'abcd' }, { content: 'ef' }])).toBe(2);
  });

  it('REQ-126: every aliased model has a price', () => {
    for (const chain of Object.values(ALIASES)) {
      for (const t of chain) expect(PRICES[t.model], t.model).toBeDefined();
    }
  });
});

describe('aliases', () => {
  it('REQ-125: fast and smart try alpha, then beta', () => {
    expect(chainFor('fast')?.map((t) => `${t.provider}/${t.model}`)).toEqual([
      'alpha/alpha-small',
      'beta/beta-small',
    ]);
    expect(chainFor('smart')?.map((t) => t.model)).toEqual(['alpha-large', 'beta-large']);
  });

  it('REQ-125: a provider model name or an inherited property is not an alias', () => {
    expect(chainFor('alpha-small')).toBeUndefined();
    expect(chainFor('toString')).toBeUndefined();
    expect(chainFor('__proto__')).toBeUndefined();
  });
});

describe('errors', () => {
  it('REQ-122: key errors are distinct 4xx codes, and only a rate limit is a 429', () => {
    expect(new PrismError('invalid_api_key', 'x').status).toBe(401);
    expect(new PrismError('budget_exhausted', 'x').status).toBe(402);
    expect(new PrismError('model_not_allowed', 'x').status).toBe(403);
    const rate = new PrismError('rate_limited', 'x', 7);
    expect([rate.status, rate.retryAfterSeconds]).toEqual([429, 7]);
  });

  it('REQ-128: an upstream refusal is permanent; outages and timeouts are 5xx', () => {
    expect(PRISM_ERRORS.upstream_rejected).toBe(422);
    expect(PRISM_ERRORS.upstream_unavailable).toBe(502);
    expect(PRISM_ERRORS.upstream_timeout).toBe(504);
    expect(PRISM_ERRORS.deadline_exceeded).toBe(504);
  });
});

describe('keys', () => {
  it('REQ-122: stores a key as its SHA-256 hex, never the key', () => {
    const h = hashKey('pk_demo_0123456789abcdef0123456789abcdef');
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).not.toContain('pk_demo');
    expect(hashKey('pk_demo_0123456789abcdef0123456789abcdef')).toBe(h);
  });
});
