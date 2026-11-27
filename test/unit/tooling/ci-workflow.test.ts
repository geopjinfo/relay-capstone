import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const dir = new URL('../../../.github/workflows/', import.meta.url);
const workflows = readdirSync(dir)
  .filter((f) => f.endsWith('.yml'))
  .map((f) => ({ name: f, text: readFileSync(new URL(f, dir), 'utf8') }));

/** Job ids: two-space-indented keys under `jobs:`. */
function jobs(text: string): string[] {
  const body = text.slice(text.indexOf('\njobs:\n'));
  return [...body.matchAll(/^ {2}([\w-]+):\s*$/gm)].map((m) => m[1] ?? '');
}

describe.each(workflows)('.github/workflows/$name', ({ text }) => {
  it('REQ-089: every action is pinned to a full commit SHA', () => {
    const uses = [...text.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1] ?? '');
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
  });

  it('REQ-089: every job has timeout-minutes', () => {
    const ids = jobs(text);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      const start = text.indexOf(`\n  ${id}:\n`);
      const next = ids
        .map((j) => text.indexOf(`\n  ${j}:\n`))
        .filter((i) => i > start)
        .sort((a, b) => a - b)[0];
      expect(text.slice(start, next), id).toMatch(/\n {4}timeout-minutes: \d+\n/);
    }
  });

  it('REQ-089: a concurrency group cancels superseded runs', () => {
    expect(text).toMatch(/\nconcurrency:\n\s+group: .+\n\s+cancel-in-progress: true\n/);
  });

  it('REQ-089: every service image is pinned by digest', () => {
    for (const m of text.matchAll(/^\s+image:\s*(\S+)/gm))
      expect(m[1]).toMatch(/@sha256:[0-9a-f]{64}$/);
  });
});
