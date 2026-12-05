// Written by `pnpm prism:fit:routing` from the training set it names; edit the data, not this.
import type { RouterWeights } from './fit.js';

export const ROUTER_WEIGHTS: RouterWeights = {
  trainedOn: 'data/routing/train.jsonl sha256:9d278d9bd2cb2313',
  threshold: 0.5,
  bias: -0.753242,
  features: {
    length: {
      mean: 0.540935,
      scale: 0.145986,
      weight: -0.307072,
    },
    instruction_length: {
      mean: 0.537557,
      scale: 0.083176,
      weight: 2.076731,
    },
    payload_share: {
      mean: 0.291059,
      scale: 0.39842,
      weight: -1.262829,
    },
    reasoning_terms: {
      mean: 0.25731,
      scale: 0.333436,
      weight: 1.219707,
    },
    trivial_terms: {
      mean: 0.285088,
      scale: 0.3174,
      weight: -1.230225,
    },
    code: {
      mean: 0.030702,
      scale: 0.150642,
      weight: 0.354802,
    },
    math: {
      mean: 0.026316,
      scale: 0.126003,
      weight: 0.917136,
    },
    constraints: {
      mean: 0.030702,
      scale: 0.094477,
      weight: 0.675996,
    },
    questions: {
      mean: 0.108187,
      scale: 0.15607,
      weight: 0.19102,
    },
  },
};
