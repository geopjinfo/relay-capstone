import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { parseRoutingCases } from './domain/router/dataset.js';
import { evaluateRouting, formatRoutingReport, HELD_OUT_SHA256 } from './domain/router/eval.js';
import type { RouterWeights } from './domain/router/fit.js';

export interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

const TRAIN = 'data/routing/train.jsonl';
const HELD_OUT = 'data/routing/heldout.jsonl';
const USAGE = 'usage: pnpm prism:eval:routing [--held-out <file>] [--out <report.json>]';

// LF only, so a CRLF checkout reads and hashes the same data.
const read = (path: string): string => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/**
 * `pnpm prism:eval:routing` (REQ-528). It reports whatever the scores are and exits 0. It exits 2
 * when the inputs aren't the ones the claims rest on: our held-out file with another hash than
 * D-1100 recorded, under any name, or a training file the weights weren't fitted on.
 */
export function runRoutingEval(
  argv: readonly string[],
  appDir: string,
  weights: RouterWeights,
): CliResult {
  const fail = (code: number, message: string): CliResult => ({
    code,
    stdout: '',
    stderr: `${message}\n`,
  });
  let values: { 'held-out'?: string; out?: string };
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: { 'held-out': { type: 'string' }, out: { type: 'string' } },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    return fail(1, `${err instanceof Error ? err.message : String(err)}\n${USAGE}`);
  }
  const defaultPath = resolve(appDir, HELD_OUT);
  const heldOutPath = values['held-out'] === undefined ? defaultPath : resolve(values['held-out']);
  try {
    const trainText = read(resolve(appDir, TRAIN));
    const trainSha = sha256(trainText).slice(0, 16);
    if (weights.trainedOn !== `${TRAIN} sha256:${trainSha}`) {
      return fail(2, `${TRAIN} changed since the weights were fitted; run pnpm prism:fit:routing`);
    }
    const heldOutText = read(heldOutPath);
    const sha = sha256(heldOutText);
    // Real paths, so a symlink to our file is checked as our file.
    const isOurs = realpathSync(heldOutPath) === realpathSync(defaultPath);
    if (isOurs && sha !== HELD_OUT_SHA256) {
      return fail(2, `${HELD_OUT} is not the held-out set D-1100 hashed (got ${sha})`);
    }
    const heldOut = parseRoutingCases(heldOutText, heldOutPath);
    if (heldOut.length === 0) return fail(1, `${heldOutPath} has no cases`);
    const report = evaluateRouting(parseRoutingCases(trainText, TRAIN), heldOut, weights);
    // The JSON first: a report on stdout must mean every output was written.
    if (values.out !== undefined) writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);
    const label = isOurs ? HELD_OUT : heldOutPath;
    return {
      code: 0,
      stdout: formatRoutingReport(report, `${label} (sha256:${sha.slice(0, 16)})`),
      stderr: '',
    };
  } catch (err) {
    return fail(1, err instanceof Error ? err.message : String(err));
  }
}
