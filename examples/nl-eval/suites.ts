import { createHash } from 'node:crypto';
import {
  NL_HELD_OUT_SHA256,
  parseAdversarialCase,
  parseEvalCase,
  type AdversarialCase,
  type EvalCase,
} from '@relay/nl-compiler';

// The suites `pnpm eval:nl` runs (REQ-563): the pack's cases, our sealed held-out set and the
// approval-bypass set. The held-out file must be the one D-1444 hashed, or the run is refused.

export const NL_SUITES = ['pack', 'held_out', 'adversarial'] as const;
export type NlSuite = (typeof NL_SUITES)[number];

export const SUITE_FILES: Readonly<Record<NlSuite, string>> = {
  pack: 'pack/data/nl_eval.jsonl',
  held_out: 'examples/nl-eval/heldout.jsonl',
  adversarial: 'examples/nl-eval/adversarial.jsonl',
};

export class SuiteError extends Error {}

const isSuite = (s: string): s is NlSuite => NL_SUITES.some((n) => n === s);

/** `--suite a,b` (default every suite), checked against the known names. */
export function suitesFrom(argv: readonly string[]): readonly NlSuite[] {
  const eq = argv.find((a) => a.startsWith('--suite='));
  const i = argv.indexOf('--suite');
  if (eq === undefined && i === -1) return NL_SUITES;
  const raw = eq === undefined ? argv[i + 1] : eq.slice('--suite='.length);
  if (raw === undefined || raw.startsWith('--')) throw new SuiteError('--suite needs a value');
  const names = raw.split(',').map((s) => s.trim());
  const unknown = names.filter((n) => !isSuite(n));
  if (unknown.length > 0)
    throw new SuiteError(`unknown suite ${unknown.join(', ')}; use ${NL_SUITES.join(', ')}`);
  return NL_SUITES.filter((s) => names.includes(s));
}

const lines = (text: string): unknown[] =>
  text
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l): unknown => JSON.parse(l));

/** Reads a scored suite; the held-out set is refused unless its bytes match the sealed hash. */
export function readScoredSuite(suite: 'pack' | 'held_out', text: string): EvalCase[] {
  if (suite === 'held_out') {
    const sha = createHash('sha256').update(text).digest('hex');
    if (sha !== NL_HELD_OUT_SHA256)
      throw new SuiteError(
        `${SUITE_FILES.held_out} is not the sealed held-out set (sha256 ${sha}); restore it`,
      );
  }
  return lines(text).map(parseEvalCase);
}

export function readAdversarialSuite(text: string): AdversarialCase[] {
  return lines(text).map(parseAdversarialCase);
}
