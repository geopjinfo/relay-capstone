import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { claimProblems, EMPTY_STATES, ILLUSTRATION_CAPTIONS } from '../../src/copy/copy.js';

// Found from the working directory, as the other console file tests do.
const dir = join(process.cwd().replace(/\/apps\/console$/, ''), 'apps/console/src/illustrations');
const SUBJECTS = ['approvals', 'runs', 'workflows'];
const SETS = ['developer', 'simple'] as const;
const read = (set: string, subject: string): string =>
  readFileSync(join(dir, set, `${subject}.svg`), 'utf8');
const layer = (svg: string, id: string): string =>
  new RegExp(`<g id="${id}"([^>]*)>([\\s\\S]*?)</g>`).exec(svg)?.[0] ?? '';

describe('illustration files (REQ-306)', () => {
  it('REQ-306: a Developer and a Simple drawing exist for each subject, and nothing else', () => {
    for (const set of SETS) {
      expect(readdirSync(join(dir, set)).sort()).toEqual(SUBJECTS.map((s) => `${s}.svg`));
    }
  });

  it('REQ-306: each file is a plain SVG with an ink and an accent layer, no style, script or link', () => {
    for (const set of SETS) {
      for (const subject of SUBJECTS) {
        const svg = read(set, subject);
        expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 160 96"/);
        expect(svg).toMatch(/<title>[^<]+<\/title>/);
        expect(svg.match(/<g id="/g)).toHaveLength(2);
        expect(layer(svg, 'ink')).not.toBe('');
        expect(layer(svg, 'accent')).not.toBe('');
        expect(svg).not.toMatch(/<style|\sstyle=|<script|\son[a-z]+=|href=|<image|<foreignObject/i);
        // No reference out of the file, no entity tricks and no link, in any attribute.
        expect(svg).not.toMatch(/url\(|<!DOCTYPE|<!ENTITY|<a[\s>]|&[a-z]+;|xlink:/i);
        // Exactly the two layers, with no group nested inside either one.
        expect(svg.match(/<g\b/g)).toHaveLength(2);
      }
    }
  });

  it('REQ-306: every colour is currentColor, so the theme picks ink and the one accent', () => {
    for (const set of SETS) {
      for (const subject of SUBJECTS) {
        const svg = read(set, subject);
        const paints = [...svg.matchAll(/\s(fill|stroke|color|stop-color)="([^"]*)"/g)].map(
          (m) => m[2],
        );
        expect(new Set(paints)).toEqual(new Set(['none', 'currentColor']));
        expect(svg).not.toMatch(/#[0-9a-f]{3,8}\b|rgb\(|hsl\(|oklch\(/i);
        // `<use>` copies a layer without the root's attributes, so each layer sets its own paint.
        for (const id of ['ink', 'accent']) {
          expect(layer(svg, id)).toMatch(/<g id="[a-z]+" fill="none" stroke="currentColor"/);
        }
      }
    }
  });

  it('REQ-306: Developer is schematic and Simple is friendlier', () => {
    for (const subject of SUBJECTS) {
      const dev = read('developer', subject);
      const simple = read('simple', subject);
      expect(dev).toMatch(/stroke-width="1\.5" stroke-linecap="square" stroke-linejoin="miter"/);
      expect(dev).not.toMatch(/\srx=|<circle|stroke-linecap="round"/);
      expect(simple).toMatch(/stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/);
    }
  });

  it('REQ-306: the drawings are static, with no animation in the file', () => {
    for (const set of SETS) {
      for (const subject of SUBJECTS) {
        expect(read(set, subject)).not.toMatch(/<animate|<set\b|@keyframes|transition/);
      }
    }
  });

  it('REQ-306: Simple captions are short sentence-case lines that pass the claims check', () => {
    for (const caption of Object.values(ILLUSTRATION_CAPTIONS)) {
      expect(caption).toMatch(/^[A-Z][^A-Z.!?]*$/);
      expect(caption.split(' ').length).toBeLessThanOrEqual(7);
      expect(claimProblems(caption)).toEqual([]);
    }
    for (const state of Object.values(EMPTY_STATES)) {
      expect(SUBJECTS).toContain(state.illustration);
    }
  });

  it('REQ-306: every line is measured as length 1, so the page can draw it once like a pen', () => {
    for (const set of SETS) {
      for (const subject of SUBJECTS) {
        const shapes =
          read(set, subject).match(/<(path|rect|circle|line|polyline|polygon|ellipse)\b[^>]*>/g) ??
          [];
        expect(shapes.length, `${set}/${subject}`).toBeGreaterThan(0);
        for (const shape of shapes) expect(shape, `${set}/${subject}`).toContain('pathLength="1"');
      }
    }
  });

  it('REQ-306: a dashed line keeps its dashes once measured as length 1', () => {
    for (const set of SETS) {
      for (const subject of SUBJECTS) {
        for (const m of read(set, subject).matchAll(/stroke-dasharray="([^"]+)"/g)) {
          // Dashes are in pathLength units: a dash of 1 or more covers the whole line.
          const dashes = (m[1] ?? '')
            .trim()
            .split(/[\s,]+/)
            .map(Number);
          for (const d of dashes) expect(d, `${set}/${subject}`).toBeLessThan(0.5);
        }
      }
    }
  });

  it('REQ-306: the drawing plots once in pen steps, ink then accent, and is simply drawn under cut motion', () => {
    const css = readFileSync(
      join(process.cwd().replace(/\/apps\/console$/, ''), 'apps/console/src/styles/global.css'),
      'utf8',
    );
    expect(css).toMatch(
      /\.illustration-draw use \{[^}]*stroke-dasharray: 1;[^}]*animation: illustration-draw calc\(var\(--dur-watch\) \* 2\) var\(--ease-progress\) 1 both;/,
    );
    expect(css).toMatch(
      /\.illustration-draw use:last-of-type \{[^}]*animation-delay: calc\(var\(--dur-watch\) \* 2\);/,
    );
    expect(css).toMatch(/\.illustration-draw use \{\s*@variant motion-cut \{\s*animation: none;/);
    const frames = /@keyframes illustration-draw \{[\s\S]*?\n\}/.exec(css)?.[0] ?? '';
    expect(frames).toMatch(/from \{\s*stroke-dashoffset: 1;/);
    expect(frames).toMatch(/to \{\s*stroke-dashoffset: 0;/);
  });
});
