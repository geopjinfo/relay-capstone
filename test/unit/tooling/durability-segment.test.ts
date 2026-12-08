import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const root = new URL('../../../', import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), 'utf8');
const SEGMENT = 'docs/showcases/durability.md';

/** Body rows of the first table under `## heading`, as trimmed cells. */
function table(markdown: string, heading: string): string[][] {
  const start = markdown.indexOf(`\n## ${heading}\n`);
  if (start < 0) throw new Error(`no "## ${heading}" section`);
  const rest = markdown.slice(start + heading.length + 5);
  const end = rest.search(/\n## /);
  const lines = (end < 0 ? rest : rest.slice(0, end)).split('\n').filter((l) => l.startsWith('|'));
  return lines.slice(2).map((l) =>
    l
      .slice(1, -1)
      .split('|')
      .map((c) => c.trim()),
  );
}

/** Every EXPERIMENTS.md section headed `## E-NNN`, joined when an id heads two sections. */
function experiments(): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of read('EXPERIMENTS.md').split(/\n(?=## E-\d{3} )/)) {
    const id = /^## (E-\d{3}) /.exec(part)?.[1];
    if (id !== undefined) out.set(id, (out.get(id) ?? '') + part);
  }
  return out;
}

const numbers = (text: string): string[] => text.match(/\d[\d,]*(?:\.\d+)?/g) ?? [];
const seconds = (clock: string): number => {
  const [m, s] = clock.split(':').map(Number);
  return (m ?? 0) * 60 + (s ?? 0);
};

describe('G14 durability segment (REQ-595)', () => {
  const segment = read(SEGMENT);
  const figures = table(segment, 'Figures');
  const script = table(segment, 'Script');

  it('REQ-595: every figure cites a measured entry that holds each of its numbers', () => {
    const entries = experiments();
    expect(figures.length).toBeGreaterThan(0);
    for (const [id, figure, source] of figures) {
      const entry = entries.get(source ?? '');
      expect(entry, `${String(id)} cites ${String(source)}`).toBeDefined();
      for (const n of numbers(figure ?? ''))
        expect(entry, `${String(id)}: ${n} is not in ${String(source)}`).toContain(n);
    }
  });

  it('REQ-595: the script runs back to back from 0:00 and ends by 1:00', () => {
    let at = 0;
    for (const [time] of script) {
      const m = /^(\d+:\d\d)-(\d+:\d\d)$/.exec(time ?? '');
      expect(m, `bad time "${String(time)}"`).not.toBeNull();
      expect(seconds(m?.[1] ?? '')).toBe(at);
      at = seconds(m?.[2] ?? '');
    }
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThanOrEqual(60);
  });

  it('REQ-595: every number the voice says comes from the figures table', () => {
    const checked = figures.map((f) => f[1] ?? '').join(' ');
    for (const [time, , , voice] of script)
      for (const n of numbers(voice ?? ''))
        expect(checked, `${String(time)} says ${n}`).toContain(n);
  });

  it('REQ-595: the ADRs are numbered without a gap and the segment links each one it names', () => {
    const adrs = readdirSync(new URL('docs/adr/', root))
      .filter((f) => /^\d{4}-.+\.md$/.test(f))
      .sort();
    adrs.forEach((f, i) => {
      expect(f.slice(0, 4)).toBe(String(i).padStart(4, '0'));
    });
    for (const [, file] of segment.matchAll(/\]\(\.\.\/adr\/([^)]+)\)/g))
      expect(adrs).toContain(file);
  });
});
