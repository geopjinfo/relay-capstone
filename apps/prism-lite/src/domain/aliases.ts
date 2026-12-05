import type { Price } from './prices.js';

/** One upstream to try: which provider and the model name it serves. */
export interface Target {
  readonly provider: string;
  readonly model: string;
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
export function chainFor(alias: string): readonly Target[] | undefined {
  return Object.hasOwn(ALIASES, alias) ? ALIASES[alias] : undefined;
}
