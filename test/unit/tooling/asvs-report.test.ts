import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repo = fileURLToPath(new URL('../../..', import.meta.url));
const report = readFileSync(`${repo}/docs/asvs-l2-report.md`, 'utf8');

const VERDICTS = ['Met', 'Partial', 'Not met', 'Exception', 'N/A'] as const;
const isVerdict = (v: string): boolean => VERDICTS.some((x) => x === v);

/** The text under a `## ` or `### ` heading, up to the next heading at its level or above. */
function section(heading: string): string {
  const start = report.indexOf(`\n${heading}\n`);
  if (start < 0) return '';
  const depth = heading.indexOf(' ');
  const next = /\n(#{2,3}) /g;
  next.lastIndex = start + 1;
  for (let m = next.exec(report); m !== null; m = next.exec(report)) {
    if ((m[1] ?? '').length <= depth) return report.slice(start, m.index);
  }
  return report.slice(start);
}

/** Table body rows as cells, header and separator dropped. */
function rows(text: string, first: RegExp): string[][] {
  return text
    .split('\n')
    .filter((l) => l.startsWith('| ') && first.test(l.slice(2)))
    .map((l) =>
      l
        .slice(1, -1)
        .split(' | ')
        .map((c) => c.trim()),
    );
}

const requirements = rows(section('## Requirements'), /^V\d+\.\d+\.\d+ /);
const findings = rows(section('### Findings'), /^V\d+\.\d+\.\d+ /);

describe('ASVS L2 report in multi mode (REQ-768)', () => {
  it('REQ-768: every requirement row has a multi-mode verdict next to its current one', () => {
    expect(requirements).toHaveLength(253);
    for (const r of requirements) {
      const [id = '', , now = '', multi = ''] = r;
      expect(r.length, id).toBeGreaterThanOrEqual(6);
      expect(isVerdict(now), `${id} now: ${now}`).toBe(true);
      expect(isVerdict(multi), `${id} multi: ${multi}`).toBe(true);
    }
  });

  it('REQ-768: the summary counts match the rows', () => {
    const summary = rows(section('## Summary'), /^(Met|Partial|Not met|Exception|N\/A|Total) /);
    for (const [verdict = '', , now = '', multi = ''] of summary) {
      const count = (col: number) =>
        requirements.filter((r) => verdict === 'Total' || r[col] === verdict).length;
      expect(Number(now), `${verdict} now`).toBe(count(2));
      expect(Number(multi), `${verdict} multi`).toBe(count(3));
    }
  });

  it('REQ-768: a row whose verdict changes in multi mode is a finding with the same verdicts', () => {
    const byId = new Map(findings.map((f) => [f[0] ?? '', f]));
    for (const [id = '', , now = '', multi = ''] of requirements) {
      if (now === multi) continue;
      const f = byId.get(id);
      expect(f, `${id} missing from the findings`).toBeDefined();
      expect([f?.[1], f?.[2]], id).toEqual([now, multi]);
    }
  });

  it('REQ-768: each finding cites evidence, and a gap names the REQ that closes it', () => {
    for (const [id = '', , multi = '', evidence = '', closes = ''] of findings) {
      expect(requirements.find((r) => r[0] === id)?.[3], id).toBe(multi);
      expect(evidence, id).toMatch(/\.(ts|sql|yaml|md)\b|REQ-\d{3}|As V\d/);
      if (multi === 'Partial' || multi === 'Not met')
        expect(closes, id).toMatch(/REQ-\d{3}|D-\d+|As V\d/);
    }
  });

  it('REQ-768: the run names the leak suites, their pass counts and the commit', () => {
    const run = section('### Run');
    expect(run).toMatch(/`[0-9a-f]{9}`/);
    for (const suite of [
      'apps/api/test/integration/cross-tenant-leak.int.test.ts',
      'packages/db/test/integration/migrations/tenant-leak-api.int.test.ts',
    ]) {
      expect(run, suite).toMatch(new RegExp(`${suite.replaceAll('.', '\\.')}.*\\d+ passed`));
    }
  });
});
