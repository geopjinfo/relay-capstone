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

describe('chaos demo motion (D-2388)', () => {
  it('REQ-490: the takeover pulse plays once, moves only opacity and transform, and is off under cut motion', () => {
    const mark = rule('.takeover-mark');
    expect(mark).toMatch(/animation: takeover-mark var\(--dur-watch\) var\(--ease\) 1 both;/);
    expect(mark).toMatch(/@variant motion-cut \{\s*animation: none;/);
    const frames = rule('@keyframes takeover-mark');
    expect(frames).not.toBe('');
    expect(frames.replace(/\b(from|to|opacity|transform)\b/g, '')).not.toMatch(/[a-z-]+:/);
  });
});
