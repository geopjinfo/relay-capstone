import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (path: string): string =>
  readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
const html = read('../../index.html');
const css = read('../../src/site.css');
const hero = /<section class="hero"[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';

function text(fragment: string): string {
  return fragment
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function rule(selector: string, source = css): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|\\n)${escaped} \\{([^}]*)\\}`).exec(source)?.[1] ?? '';
}

describe('hero (REQ-391)', () => {
  it('REQ-391: leads with the promise and one sentence on who it is for', () => {
    expect(text(/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(hero)?.[1] ?? '')).toBe(
      'Every run finishes, and you can show how.',
    );
    const lead = text(/<p class="lead">([\s\S]*?)<\/p>/.exec(hero)?.[1] ?? '');
    expect(lead.split(/(?<=\.)\s/)).toHaveLength(1);
    expect(lead).toMatch(/^For /);
  });

  it('REQ-391: offers two calls to action, See it run and Read the docs', () => {
    const links = [
      ...hero.matchAll(
        /<a\s+class="btn-link[^"]*"\s+href="([^"]+)"(?:\s+data-cta="[^"]*")?\s*>([^<]+)<\/a\s*>/g,
      ),
    ];
    expect(links.map((m) => (m[2] ?? '').trim())).toEqual(['See it run', 'Read the docs']);
    // Until the live demo lands (REQ-392), See it run goes to the proof points.
    expect(links[0]?.[1]).toBe('#proof-title');
    expect(html).toContain('id="proof-title"');
    expect(links[1]?.[1]).toBe('https://github.com/geopjinfo/relay-capstone#readme');
  });

  it('REQ-391: the Trace mark plots once in steps, then stays still, and is decoration', () => {
    expect(hero).toMatch(/<svg\s+class="trace"[^>]*aria-hidden="true"/);
    const path = rule('.trace path');
    expect(path).toMatch(
      /animation: plot calc\(var\(--dur-watch\) \* 4\) var\(--ease-progress\) 1 both;/,
    );
    expect(path).toMatch(/stroke-dashoffset: 0;/);
    expect(css).not.toMatch(/infinite/);
    // Under the 5 s loop cap even though it runs once: 4 x 240 ms plus the end node's fade.
    const reduced =
      /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? '';
    expect(reduced).toMatch(/\.trace path,\s*\.trace-end \{\s*animation: none;/);
  });

  it('REQ-391: only colour, opacity and dash offset move (ADR-0005 rule 3)', () => {
    const frames = [...css.matchAll(/@keyframes [\w-]+ \{([\s\S]*?)\n\}/g)].map((m) => m[1] ?? '');
    expect(frames.length).toBeGreaterThan(0);
    for (const body of frames) {
      for (const prop of body.matchAll(/([a-z-]+):/g)) {
        expect(['stroke-dashoffset', 'opacity', 'transform', 'background-color']).toContain(
          prop[1],
        );
      }
    }
  });
});
