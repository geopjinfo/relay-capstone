import type { Price } from './prices.js';

/** The providers the gateway has a base URL for. */
export const PROVIDERS = ['alpha', 'beta'] as const;

/** One upstream to try: which provider and the model name it serves. */
export interface Target {
  readonly provider: string;
  readonly model: string;
  /** A connection target's provider name from the allowlist; `provider` is then its id. */
  readonly vendor?: string;
  readonly price?: Price;
}

// The pack mocks serve <name>-small and <name>-large; each alias tries alpha, then beta (REQ-125).
export const ALIASES: Readonly<Record<string, readonly Target[]>> = {
  fast: [
    { provider: 'alpha', model: 'alpha-small' },
    { provider: 'beta', model: 'beta-small' },
  ],
  smart: [
    { provider: 'alpha', model: 'alpha-large' },
    { provider: 'beta', model: 'beta-large' },
  ],
};

/** The ordered chain for an alias, or undefined for a name that isn't one. */
export function chainFor(
  alias: string,
  routes: Readonly<Record<string, readonly Target[]>> = ALIASES,
): readonly Target[] | undefined {
  return Object.hasOwn(routes, alias) ? routes[alias] : undefined;
}
