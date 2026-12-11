import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DIALOG_BACKDROP, dialogPopup } from '../../src/components/dialog-frame.js';
import { MOTION, springAt } from '../../src/motion/tokens.js';

const src = fileURLToPath(new URL('../../src', import.meta.url));
const strip = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '');
const tokensCss = strip(readFileSync(join(src, 'styles/tokens.css'), 'utf8'));
const globalCss = strip(readFileSync(join(src, 'styles/global.css'), 'utf8'));

function token(name: string): string {
  return new RegExp(`${name}:\\s*([^;]+);`).exec(tokensCss)?.[1]?.trim() ?? '';
}

/** The body of the first rule whose selector is exactly `selector`. */
function rule(selector: string): string {
  const at = globalCss.indexOf(`${selector} {`);
  if (at < 0) return '';
  const open = globalCss.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < globalCss.length; i += 1) {
    if (globalCss[i] === '{') depth += 1;
    if (globalCss[i] === '}') depth -= 1;
    if (depth === 0) return globalCss.slice(open + 1, i);
  }
  return '';
}

describe('overlay spring (ADR-0013)', () => {
  it('REQ-347: the slow step is 420 ms and the script mirror agrees', () => {
    expect(token('--dur-slow')).toBe('420ms');
    expect(`${String(MOTION.slow)}ms`).toBe(token('--dur-slow'));
  });

  it('REQ-347: the spring easing is the 520/34 spring sampled across the slow step', () => {
    const points = (/^linear\(([^)]+)\)$/.exec(token('--ease-spring'))?.[1] ?? '')
      .split(',')
      .map(Number);
    expect(points.length).toBeGreaterThan(10);
    expect(points[0]).toBe(0);
    expect(points.at(-1)).toBe(1);
    const last = points.length - 1;
    points.forEach((p, i) => {
      expect(p).toBeCloseTo(i === last ? 1 : springAt((MOTION.slow / 1000) * (i / last)), 2);
    });
    // A spring overshoots a little and settles; that is the point, kept small.
    expect(Math.max(...points)).toBeLessThan(1.05);
  });

  it('REQ-303: dialogs spring in by scale, fade out without moving, and drop the scale under cut motion', () => {
    const popup = rule('.overlay-spring');
    expect(popup).toMatch(
      /transition:\s*opacity var\(--dur-base\) var\(--ease\),\s*scale var\(--dur-slow\) var\(--ease-spring\)/,
    );
    expect(rule('.overlay-spring[data-starting-style]')).toMatch(
      /opacity:\s*0;[\s\S]*scale:\s*0\.96;/,
    );
    const ending = rule('.overlay-spring[data-ending-style]');
    expect(ending).toMatch(/opacity:\s*0;/);
    expect(ending).toContain('calc(var(--dur-base) * var(--dur-exit-factor))');
    expect(ending).not.toContain('scale');
    expect(popup).toMatch(/@variant motion-cut \{[\s\S]*scale:\s*none/);
    expect(rule('.scrim-fade')).toMatch(/transition:\s*opacity var\(--dur-base\) var\(--ease\)/);
  });

  it('REQ-303: every confirm, decision and form dialog uses the spring and the fading scrim', () => {
    for (const f of ['confirm-dialog.tsx', 'decision-dialog.tsx', 'form-dialog.tsx']) {
      const text = readFileSync(join(src, 'components', f), 'utf8');
      expect(text, f).toMatch(/AlertDialog\.Backdrop className=\{DIALOG_BACKDROP\}/);
      expect(text, f).toMatch(/AlertDialog\.Popup[\s\S]{0,120}className=\{dialogPopup\(/);
    }
    // The shared frame (REQ-795) carries the spring and the fade for all of them.
    expect(DIALOG_BACKDROP.split(' ')).toContain('scrim-fade');
    expect(dialogPopup().split(' ')).toContain('overlay-spring');
  });
});
