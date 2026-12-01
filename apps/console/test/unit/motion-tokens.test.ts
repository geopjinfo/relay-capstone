import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { exitDuration, MOTION } from '../../src/motion/tokens.js';

const stylesDir = fileURLToPath(new URL('../../src/styles', import.meta.url));
const tokensCss = readFileSync(join(stylesDir, 'tokens.css'), 'utf8').replace(
  /\/\*[\s\S]*?\*\//g,
  '',
);
const globalCss = readFileSync(join(stylesDir, 'global.css'), 'utf8').replace(
  /\/\*[\s\S]*?\*\//g,
  '',
);

/** Every `--name: value;` in the light :root block. */
function rootTokens(): Map<string, string> {
  const start = /^:root \{/m.exec(tokensCss);
  const from = (start?.index ?? 0) + (start?.[0].length ?? 0);
  const body = tokensCss.slice(from, tokensCss.indexOf('}', from));
  return new Map(
    [...body.matchAll(/(--[a-z-]+):\s*([^;]+);/g)].map((m) => [m[1] ?? '', (m[2] ?? '').trim()]),
  );
}

describe('motion tokens (REQ-347)', () => {
  const root = rootTokens();

  it('REQ-347: the four durations, the exit factor and the loop cap are brand C values', () => {
    expect(root.get('--dur-instant')).toBe('80ms');
    expect(root.get('--dur-fast')).toBe('120ms');
    expect(root.get('--dur-base')).toBe('160ms');
    expect(root.get('--dur-watch')).toBe('240ms');
    expect(root.get('--dur-exit-factor')).toBe('0.75');
    expect(root.get('--loop-max-count')).toBe('3');
    expect(root.get('--loop-max-time')).toBe('5s');
  });

  it('REQ-347: one easing with no overshoot, and progress moves in steps', () => {
    const ease = root.get('--ease') ?? '';
    expect(ease).toBe('cubic-bezier(0.4, 0, 0.2, 1)');
    const [, y1, , y2] = (/cubic-bezier\(([^)]+)\)/.exec(ease)?.[1] ?? '').split(',').map(Number);
    // A y outside 0..1 overshoots or pulls back, which brand C never does.
    for (const y of [y1, y2]) expect(y).toBeGreaterThanOrEqual(0);
    for (const y of [y1, y2]) expect(y).toBeLessThanOrEqual(1);
    expect(root.get('--ease-progress')).toMatch(/^steps\(\d+, end\)$/);
  });

  it('REQ-347: motion tokens are theme-free, so the dark blocks never redefine them', () => {
    const dark = tokensCss.slice(tokensCss.indexOf('@media (prefers-color-scheme: dark)'));
    expect(dark).not.toMatch(/--(dur|ease|loop)-/);
  });

  it('REQ-347: the TypeScript mirror matches the stylesheet', () => {
    expect(`${String(MOTION.instant)}ms`).toBe(root.get('--dur-instant'));
    expect(`${String(MOTION.fast)}ms`).toBe(root.get('--dur-fast'));
    expect(`${String(MOTION.base)}ms`).toBe(root.get('--dur-base'));
    expect(`${String(MOTION.watch)}ms`).toBe(root.get('--dur-watch'));
    expect(String(MOTION.exitFactor)).toBe(root.get('--dur-exit-factor'));
    expect(`cubic-bezier(${MOTION.ease.join(', ')})`).toBe(root.get('--ease'));
    expect(String(MOTION.loopMax.count)).toBe(root.get('--loop-max-count'));
    expect(`${String(MOTION.loopMax.ms / 1000)}s`).toBe(root.get('--loop-max-time'));
  });

  it('REQ-347: exits run at three quarters of their entrance', () => {
    expect(exitDuration(MOTION.base)).toBe(120);
    expect(exitDuration(MOTION.fast)).toBe(90);
  });

  it('REQ-347: Tailwind and components take timing from the tokens, not raw numbers', () => {
    expect(globalCss).toMatch(/--ease-instrument:\s*var\(--ease\);/);
    const srcDir = fileURLToPath(new URL('../../src', import.meta.url));
    const files = readdirSync(srcDir, { recursive: true, encoding: 'utf8' }).filter((f) =>
      /\.tsx?$/.test(f),
    );
    for (const f of files) {
      const text = readFileSync(join(srcDir, f), 'utf8');
      expect(text, f).not.toMatch(/\bduration-\[\d/);
      expect(text, f).not.toMatch(/\bdelay-\[\d/);
    }
  });
});
