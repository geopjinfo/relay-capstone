import type { RouterWeights } from './fit.js';

/** The weights module `pnpm prism:fit:routing` writes, before the formatter runs on it. */
export function renderWeights(w: RouterWeights): string {
  return [
    '// Written by `pnpm prism:fit:routing` from the training set it names; edit the data, not this.',
    "import type { RouterWeights } from './fit.js';",
    '',
    `export const ROUTER_WEIGHTS: RouterWeights = ${JSON.stringify(w, null, 2)};`,
    '',
  ].join('\n');
}
