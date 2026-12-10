import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { claimProblems } from '../../../console/src/copy/copy.js';

const read = (path: string): string =>
  readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
const html = read('../../index.html');
const css = read('../../src/site.css');
const text = (fragment: string): string =>
  fragment
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const section = /<section class="story"[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';

describe('the crash story (REQ-399, D-2159)', () => {
  it('REQ-399: five steps in order, trigger to resume, after the demo and before the proof points', () => {
    const labels = [...section.matchAll(/<h3>([\s\S]*?)<\/h3>/g)].map((m) => text(m[1] ?? ''));
    expect(labels).toEqual([
      'A webhook starts the run',
      'The model picks from your list',
      'A person approves the big ones',
      'The worker dies mid-call',
      'Another worker finishes it, once',
    ]);
    expect(html.indexOf('id="story-title"')).toBeGreaterThan(html.indexOf('id="demo-title"'));
    expect(html.indexOf('id="story-title"')).toBeLessThan(html.indexOf('id="proof-title"'));
  });

  it('REQ-399: the words carry the story; the drawn trace is decoration', () => {
    expect(section).toMatch(/<section class="story" id="story" aria-labelledby="story-title">/);
    expect(section).toMatch(/<div class="story-trace" aria-hidden="true">/);
    // Nothing to tab to inside the story, and no inline style for the CSP.
    expect(section).not.toMatch(/<(a|button|input|select|textarea)\b|tabindex|\sstyle=/);
    for (const s of [...section.matchAll(/<p>([\s\S]*?)<\/p>/g)].map((m) => text(m[1] ?? ''))) {
      expect(claimProblems(s), s).toEqual([]);
    }
  });

  it('REQ-399: the story pins and plays only with scroll timelines and full motion, and stays a plain list otherwise', () => {
    const block = /@supports \(animation-timeline: view\(\)\) \{[\s\S]*?\n\}/.exec(css)?.[0] ?? '';
    expect(block).toContain('prefers-reduced-motion: no-preference');
    expect(block).toMatch(/\.story \{[^}]*height: 420vh;/);
    expect(block).toMatch(/\.story-pin \{[^}]*position: sticky;/);
    expect(block).toMatch(/animation-timeline: --story;/);
    // Outside that block nothing is sticky or tall, so no-JS, old browsers and reduce read it top to bottom.
    const outside = css.replace(block, '');
    expect(outside).not.toMatch(/\.story[^{]*\{[^}]*(position: sticky|420vh)/);
  });
});
