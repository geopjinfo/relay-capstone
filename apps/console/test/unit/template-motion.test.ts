import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = fileURLToPath(new URL('../../src', import.meta.url));
const css = readFileSync(join(src, 'styles/global.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** The body of the first rule whose selector is exactly `selector`. */
function rule(selector: string): string {
  const at = css.indexOf(`${selector} {`);
  if (at < 0) return '';
  const open = css.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    if (css[i] === '}') depth -= 1;
    if (depth === 0) return css.slice(open + 1, i);
  }
  return '';
}

describe('template gallery motion (D-2277)', () => {
  it('REQ-342: a card lifts 2 px only under a hovering pointer, and cut motion keeps the edge change alone', () => {
    const lift = rule('.card-lift');
    expect(lift).toMatch(
      /@media \(hover: hover\) \{\s*&:hover \{\s*transform: translateY\(-2px\);\s*border-color: var\(--border-strong\);/,
    );
    const cut = /@variant motion-cut \{([\s\S]*)\}\s*$/.exec(lift)?.[1] ?? '';
    expect(cut).toMatch(/transition: border-color var\(--dur-base\) var\(--ease\);/);
    expect(cut).toMatch(/&:hover \{\s*transform: none;/);
  });

  it('REQ-342: the preview sheet springs in from its edge, fades out in place, and only fades under cut motion', () => {
    expect(rule('.sheet-slide')).toMatch(/transform var\(--dur-slow\) var\(--ease-spring\)/);
    expect(rule('.sheet-slide[data-starting-style]')).toMatch(
      /opacity: 0;\s*transform: translateX\(2rem\);/,
    );
    const ending = rule('.sheet-slide[data-ending-style]');
    expect(ending).toMatch(/opacity: 0;/);
    expect(ending).not.toMatch(/transform/);
    expect(rule('.sheet-slide')).toMatch(
      /@variant motion-cut \{\s*transition: opacity[^;]*;\s*transform: none;/,
    );
  });

  it('REQ-342: the grid cross-fade is opacity only and off under cut motion', () => {
    expect(rule('@keyframes grid-swap')).toMatch(/^\s*from \{\s*opacity: 0;\s*\}\s*$/);
    expect(rule('.grid-swap')).toMatch(/@variant motion-cut \{\s*animation: none;/);
  });
});
