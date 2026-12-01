import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// ADR-0005 rule 3: only compositor-friendly properties move, so a long list never repaints
// or lays out on every frame of an animation.
const SRC = join(process.cwd().replace(/\/apps\/console$/, ''), 'apps/console/src');
const ALLOWED = new Set([
  'opacity',
  'transform',
  'translate',
  'rotate',
  'scale',
  'stroke-dashoffset',
  'background-color',
]);
// Tailwind's transition utilities and the properties each one moves.
const TRANSITIONS: Record<string, string[]> = {
  'transition-none': [],
  'transition-opacity': ['opacity'],
  'transition-transform': ['transform', 'translate', 'rotate', 'scale'],
  'transition-colors': [
    'color',
    'background-color',
    'border-color',
    'outline-color',
    'fill',
    'stroke',
  ],
  transition: ['color', 'background-color', 'box-shadow', 'filter', 'opacity', 'transform'],
  'transition-all': ['all'],
  'transition-shadow': ['box-shadow'],
};
// Colour changes on hover are paint on one element, not layout; rule 3 lists background-color
// and the button's border and text colour go with it.
const COLOUR = new Set(['color', 'border-color', 'outline-color', 'fill', 'stroke']);
// Tailwind's built-in keyframes: spin and bounce move transform, pulse and ping opacity/transform.
const BUILT_IN_KEYFRAMES: Record<string, string[]> = {
  spin: ['transform'],
  ping: ['transform', 'opacity'],
  pulse: ['opacity'],
  bounce: ['transform'],
};

function files(ext: RegExp): { path: string; text: string }[] {
  return readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((f) => ext.test(f))
    .map((f) => ({ path: f, text: readFileSync(join(SRC, f), 'utf8') }));
}

/** Every class-like token in a source file, with its variants (hover:, motion-safe:) dropped. */
function utilities(text: string): string[] {
  const out: string[] = [];
  for (const [, chunk] of text.matchAll(/["'`]([^"'`]*)["'`]/g)) {
    for (const token of (chunk ?? '').split(/\s+/)) {
      // The last colon outside square brackets separates the variants from the utility.
      let depth = 0;
      let cut = -1;
      for (let i = 0; i < token.length; i += 1) {
        if (token[i] === '[') depth += 1;
        else if (token[i] === ']') depth -= 1;
        else if (token[i] === ':' && depth === 0) cut = i;
      }
      out.push(token.slice(cut + 1));
    }
  }
  return out;
}

function transitionProps(utility: string): string[] | null {
  if (!/^transition(-|$)/.test(utility)) return null;
  const arbitrary = /^transition-\[([^\]]+)\]$/.exec(utility);
  if (arbitrary) return (arbitrary[1] ?? '').split(',').map((p) => p.trim());
  return TRANSITIONS[utility] ?? [`unknown utility ${utility}`];
}

function keyframes(css: string): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const m of css.matchAll(/@keyframes\s+([\w-]+)\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)) {
    const props = [...(m[2] ?? '').matchAll(/([a-z-]+)\s*:/g)].map((p) => p[1] ?? '');
    found.set(m[1] ?? '', props);
  }
  return found;
}

describe('motion performance (REQ-356)', () => {
  const sources = files(/\.(ts|tsx)$/);
  const css = files(/\.css$/);
  const custom = new Map(css.flatMap((f) => [...keyframes(f.text)]));

  it('REQ-356: every transition utility moves only rule 3 properties', () => {
    const bad: string[] = [];
    for (const { path, text } of sources) {
      for (const utility of utilities(text)) {
        const props = transitionProps(utility);
        if (props === null) continue;
        for (const p of props)
          if (!ALLOWED.has(p) && !COLOUR.has(p)) bad.push(`${path}: ${utility}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('REQ-356: every animate-* utility and @keyframes moves only rule 3 properties', () => {
    const bad: string[] = [];
    for (const { path, text } of sources) {
      for (const utility of utilities(text)) {
        const name = /^animate-\[?([a-z][\w-]*)/.exec(utility)?.[1];
        if (name === undefined || name === 'none') continue;
        const props = custom.get(name) ?? BUILT_IN_KEYFRAMES[name];
        if (props === undefined) bad.push(`${path}: ${utility} has no known keyframes`);
        else for (const p of props) if (!ALLOWED.has(p)) bad.push(`${path}: ${utility} moves ${p}`);
      }
    }
    for (const [name, props] of custom)
      for (const p of props) if (!ALLOWED.has(p)) bad.push(`@keyframes ${name} moves ${p}`);
    for (const { path, text } of css) {
      for (const m of text.matchAll(/(?:^|[;{\s])transition(?:-property)?\s*:\s*([^;}]+)/g)) {
        for (const part of (m[1] ?? '').split(',')) {
          const prop = part.trim().split(/\s+/)[0] ?? '';
          if (prop !== 'none' && !ALLOWED.has(prop)) bad.push(`${path}: transition on ${prop}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it('REQ-356: the checks catch a layout transition and a layout keyframe', () => {
    expect(transitionProps('transition-all')).toEqual(['all']);
    expect(transitionProps('transition-[height]')).toEqual(['height']);
    expect(utilities("className='hover:transition-[width] md:block'")).toContain(
      'transition-[width]',
    );
    expect([...keyframes('@keyframes grow { from { height: 0 } to { height: 10px } }')]).toEqual([
      ['grow', ['height', 'height']],
    ]);
  });
});
