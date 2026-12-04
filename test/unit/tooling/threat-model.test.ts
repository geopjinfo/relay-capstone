import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repo = fileURLToPath(new URL('../../..', import.meta.url));
const read = (path: string): string => readFileSync(`${repo}/${path}`, 'utf8');

const model = read('docs/architecture/threat-model.md');

const V2_BOUNDARIES = ['B8', 'B9', 'B10', 'B11', 'B12', 'B13', 'B14', 'B15'] as const;
const STRIDE = ['S', 'T', 'R', 'I', 'D', 'E'] as const;
const STATUS = /^(Built|Planned|Accepted|Partial)\b/;
const REQ = /REQ-\d{3}/;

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
      const letters = new Set(rows(boundary(id)).flatMap((r) => (r[0] ?? '').split(/,\s*/)));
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
          expect(`${control} ${status}`, where).toMatch(REQ);
        }
      }
    }
  });

  it('REQ-492: the v2 abuse cases each name the REQ whose test proves them', () => {
    const cases = rows(section('5.')).filter((r) => Number((r[0] ?? '').replace('AC', '')) >= 13);
    expect(cases.length).toBeGreaterThanOrEqual(V2_BOUNDARIES.length);
    for (const c of cases) expect(c[3] ?? '', c[0]).toMatch(REQ);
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
