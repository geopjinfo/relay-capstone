import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readRun, type PublishedRun } from './run-file.js';

/** The published run files in docs/evals/runs/, each with its problems (REQ-550). */
export function loadRuns(dir: URL): { file: string; run: PublishedRun; problems: string[] }[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((file) => {
      const parsed: unknown = JSON.parse(readFileSync(new URL(file, dir), 'utf8'));
      return { file, ...readRun(parsed) };
    });
}
