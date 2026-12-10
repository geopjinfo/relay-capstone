import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repo = fileURLToPath(new URL('../../..', import.meta.url));
const read = (path: string): string => readFileSync(`${repo}/${path}`, 'utf8');

const model = read('docs/architecture/threat-model.md');

const V2_BOUNDARIES = ['B8', 'B9', 'B10', 'B11', 'B12', 'B13', 'B14', 'B15', 'B16'] as const;
const STRIDE = ['S', 'T', 'R', 'I', 'D', 'E'] as const;
const STATUS = /^(Built|Planned|Accepted|Partial)\b/;
const REQ = /REQ-\d{3}/;

/** Traceability status by REQ id, so a Built row can be checked against a REQ that is done. */
const traced = new Map(
  read('docs/traceability.md')
    .split('\n')
    .filter((l) => l.startsWith('| REQ-'))
    .map((l) => {
      const cells = l.split('|').map((c) => c.trim());
      return [cells[1] ?? '', cells.at(-2) ?? ''] as const;
    }),
);

/** The text under a `## ` heading, up to the next one. */
function section(prefix: string): string {
  const start = model.indexOf(`\n## ${prefix}`);
  if (start < 0) return '';
  const end = model.indexOf('\n## ', start + 1);
  return model.slice(start, end < 0 ? undefined : end);
}

/** The text under the `### <boundary> ` heading inside section 4. */
function boundary(id: string): string {
  const s = section('4.');
  const start = s.search(new RegExp(`\\n### ${id} `));
  if (start < 0) return '';
  const end = s.indexOf('\n### ', start + 1);
  return s.slice(start, end < 0 ? undefined : end);
}

/** Table body rows as cells, header and separator dropped. */
function rows(text: string): string[][] {
  return text
    .split('\n')
    .filter(
      (l) => l.startsWith('| ') && !/^\|\s*-/.test(l) && !/^\| (STRIDE|#|Risk|Boundary) \|/.test(l),
    )
    .map((l) =>
      l
        .slice(1, -1)
        .split(' | ')
        .map((c) => c.trim()),
    );
}

describe('threat model v2 (REQ-492)', () => {
  it('REQ-492: the scope names every v2 area the model covers', () => {
    const scope = model.slice(0, model.indexOf('\n## 1.'));
    for (const area of [
      'AI gateway',
      'bring-your-own-key',
      'connections',
      'code step',
      'OpenAPI import',
      'chaos demo',
      'Git',
    ]) {
      expect(scope, area).toContain(area);
    }
  });

  it('REQ-492: every v2 boundary is in the boundary table and has its own STRIDE section', () => {
    const table = rows(section('3.')).map((r) => r[0]);
    for (const id of V2_BOUNDARIES) {
      expect(table, id).toContain(id);
      expect(boundary(id), id).not.toBe('');
    }
  });

  it('REQ-492: each v2 boundary covers all six STRIDE letters', () => {
    for (const id of V2_BOUNDARIES) {
      const letters = new Set(
        rows(boundary(id))
          .filter((r) => !/not applicable/i.test(r[1] ?? ''))
          .flatMap((r) => (r[0] ?? '').split(/,\s*/)),
      );
      for (const l of STRIDE) expect(letters.has(l), `${id} ${l}`).toBe(true);
    }
  });

  it('REQ-492: each v2 threat maps to a REQ or a stated accepted risk', () => {
    for (const id of V2_BOUNDARIES) {
      for (const r of rows(boundary(id))) {
        const [letters = '', threat = '', control = '', status = ''] = r;
        if (/not applicable/i.test(threat)) continue;
        const where = `${id} ${letters} ${threat}`;
        expect(r, where).toHaveLength(4);
        expect(status, where).toMatch(STATUS);
        if (status.startsWith('Accepted')) {
          // An accepted risk says why, not just the word.
          expect(status.length, where).toBeGreaterThan('Accepted'.length + 20);
        } else {
          // The status cell itself names the REQ; one cited in passing in the control doesn't count.
          expect(status, where).toMatch(REQ);
          expect(control.length, where).toBeGreaterThan(20);
        }
        if (/^(Built|Partial)\b/.test(status)) {
          const ids = [...status.matchAll(/REQ-\d{3}[a-z]?/g)].map((m) => m[0]);
          expect(
            ids.some((i) => traced.get(i) === 'done'),
            `${where}: a Built or Partial row cites a REQ that is done`,
          ).toBe(true);
        }
      }
    }
  });

  it('REQ-492: every v2 boundary has an abuse case naming the REQ whose test proves it', () => {
    const cases = rows(section('5.')).filter((r) => Number((r[0] ?? '').replace('AC', '')) >= 13);
    for (const c of cases) {
      expect(c[1] ?? '', c[0]).toMatch(/^\(B\d+\) /);
      expect(c[3] ?? '', c[0]).toMatch(REQ);
    }
    const covered = new Set(cases.map((c) => /^\((B\d+)\)/.exec(c[1] ?? '')?.[1]));
    for (const id of V2_BOUNDARIES) expect(covered.has(id), id).toBe(true);
  });

  it('REQ-492: each v2 residual risk names what closes it or why it stays', () => {
    const residual = rows(section('6.'));
    const v2 = residual.filter((r) =>
      /gateway|provider|vendor|connection|code step|spec|chaos|Git/i.test(r[0] ?? ''),
    );
    expect(v2.length).toBeGreaterThanOrEqual(5);
    for (const r of v2) expect((r[2] ?? '').length, r[0]).toBeGreaterThan(10);
  });

  it('REQ-492: SAD 11 and the landing page trust section link the model', () => {
    expect(read('docs/architecture/SAD.md')).toContain('(threat-model.md)');
    expect(read('apps/site/index.html')).toContain('docs/architecture/threat-model.md');
  });
});

describe('threat model v3 tenancy (REQ-768)', () => {
  const B17 = boundary('B17');

  it('REQ-768: tenancy has its own boundary and STRIDE section covering all six letters', () => {
    expect(rows(section('3.')).map((r) => r[0])).toContain('B17');
    expect(B17).not.toBe('');
    const letters = new Set(rows(B17).flatMap((r) => (r[0] ?? '').split(/,\s*/)));
    for (const l of STRIDE) expect(letters.has(l), l).toBe(true);
  });

  it('REQ-768: each tenancy row names its REQ, and only a done REQ backs a Built or Partial row', () => {
    for (const r of rows(B17)) {
      const [letters = '', threat = '', control = '', status = ''] = r;
      const where = `B17 ${letters} ${threat}`;
      expect(r, where).toHaveLength(4);
      expect(status, where).toMatch(STATUS);
      expect(status, where).toMatch(REQ);
      expect(control.length, where).toBeGreaterThan(20);
      if (/^(Built|Partial)\b/.test(status)) {
        const ids = [...status.matchAll(/REQ-\d{3}[a-z]?/g)].map((m) => m[0]);
        expect(
          ids.some((i) => traced.get(i) === 'done'),
          where,
        ).toBe(true);
      }
    }
  });

  it('REQ-768: the tenancy rows cover the v3 isolation requirements', () => {
    for (const id of [
      'REQ-705',
      'REQ-706',
      'REQ-714',
      'REQ-724',
      'REQ-740',
      'REQ-746',
      'REQ-754',
      'REQ-760',
      'REQ-761',
      'REQ-762',
      'REQ-763',
      'REQ-764',
      'REQ-765',
      'REQ-767',
      'REQ-780',
      'REQ-781',
    ]) {
      expect(B17, id).toContain(id);
    }
  });
});
