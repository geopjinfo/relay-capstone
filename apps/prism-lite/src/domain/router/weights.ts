// Written by `pnpm prism:fit:routing` from the training set it names; edit the data, not this.
import type { RouterWeights } from './fit.js';

export const ROUTER_WEIGHTS: RouterWeights = {
  trainedOn: 'data/routing/train.jsonl sha256:9d278d9bd2cb2313',
  threshold: 0.5,
  bias: -0.743469,
  features: {
    length: {
      mean: 0.540935,
      scale: 0.145986,
      weight: -0.289524,
    },
    instruction_length: {
      mean: 0.537557,
      scale: 0.083176,
      weight: 2.053278,
    },
    payload_share: {
      mean: 0.291059,
      scale: 0.39842,
      weight: -1.220149,
    },
    reasoning_terms: {
      mean: 0.258772,
      scale: 0.332669,
      weight: 1.186013,
    },
    trivial_terms: {
      mean: 0.289474,
      scale: 0.316884,
      weight: -1.288727,
    },
    code: {
      mean: 0.035088,
      scale: 0.162931,
      weight: 0.428507,
    },
    math: {
      mean: 0.026316,
      scale: 0.126003,
      weight: 0.912007,
    },
    constraints: {
      mean: 0.030702,
      scale: 0.094477,
      weight: 0.663438,
    },
    questions: {
      mean: 0.108187,
      scale: 0.15607,
      weight: 0.218349,
    },
  },
};
