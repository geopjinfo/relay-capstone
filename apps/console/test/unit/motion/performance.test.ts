import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

// ADR-0005 rule 3: only compositor-friendly properties move (plus grid-template-rows for a
// collapse), so a long list never lays out on every frame of an animation. Colour changes are
// paint on one element and are allowed as transitions.
const SRC = join(process.cwd().replace(/\/apps\/console$/, ''), 'apps/console/src');
const ALLOWED = new Set([
  'opacity',
  'transform',
  'translate',
  'rotate',
  'scale',
  'stroke-dashoffset',
  'background-color',
  'grid-template-rows',
]);
const COLOUR = new Set(['color', 'border-color', 'outline-color', 'fill', 'stroke']);
const allowed = (prop: string): boolean => ALLOWED.has(prop) || COLOUR.has(prop);
// Tailwind's transition utilities and the properties each one moves. Anything else named
// transition-* is unknown and fails until it is added here.
const TRANSITIONS: Record<string, string[]> = {
  'transition-none': [],
  'transition-opacity': ['opacity'],
  'transition-transform': ['transform', 'translate', 'rotate', 'scale'],
  'transition-colors': [...COLOUR, 'background-color'],
  transition: ['color', 'background-color', 'box-shadow', 'filter', 'opacity', 'transform'],
  'transition-all': ['all'],
  'transition-shadow': ['box-shadow'],
};
const BUILT_IN_KEYFRAMES: Record<string, string[]> = {
  spin: ['transform'],
  ping: ['transform', 'opacity'],
  pulse: ['opacity'],
  bounce: ['transform'],
};
// Declarations inside @keyframes that time a step rather than move anything.
const KEYFRAME_TIMING = new Set(['animation-timing-function', 'animation-composition', 'offset']);

interface Source {
  path: string;
  text: string;
}

// readdirSync gives backslashes on Windows; the checks below match forward-slash paths.
function files(ext: RegExp): Source[] {
  return readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((f) => ext.test(f))
    .map((f) => ({ path: f.split(sep).join('/'), text: readFileSync(join(SRC, f), 'utf8') }));
}

/** Splits at `sep` where it isn't inside brackets or parentheses. */
function splitTop(value: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < value.length; i += 1) {
    const c = value[i];
    if (c === '[' || c === '(') depth += 1;
    else if (c === ']' || c === ')') depth -= 1;
    else if (c === sep && depth === 0) {
      parts.push(value.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

/**
 * Every class-like token in a file, variants (hover:, motion-safe:) and the important mark
 * dropped. Tokens are whitespace-separated and cut at quotes and braces, so an apostrophe in a
 * comment or in copy can't pair with a class string's quote and hide it.
 */
export function utilities(text: string): string[] {
  const out: string[] = [];
  for (const word of text.split(/\s+/)) {
    for (const piece of word.split(/["'`{}]/)) {
      if (piece === '') continue;
      const utility = splitTop(piece, ':').at(-1) ?? '';
      out.push(utility.replace(/^!|!$/g, '').replace(/[,;]+$/, ''));
    }
  }
  return out;
}

/** The properties a transition or animation token moves, or null when it isn't one. */
export function moved(utility: string, keyframes: Map<string, string[]>): string[] | null {
  // An arbitrary property: [transition:height_200ms] or [animation:grow_1s].
  const property = /^\[(transition(?:-property)?|animation(?:-name)?):([^\]]+)\]$/.exec(utility);
  if (property) {
    const value = (property[2] ?? '').replace(/_/g, ' ');
    return property[1]?.startsWith('transition') === true
      ? transitionValue(value)
      : (keyframes.get(value.split(' ')[0] ?? '') ?? [`unknown keyframes in ${utility}`]);
  }
  if (/^transition(-|$)/.test(utility)) {
    const arbitrary = /^transition-\[([^\]]+)\]$/.exec(utility);
    if (arbitrary) return (arbitrary[1] ?? '').split(',').map((p) => p.trim());
    return TRANSITIONS[utility] ?? [`unknown utility ${utility}`];
  }
  const name =
    /^animate-\[([a-z][a-z-]*)/.exec(utility)?.[1] ?? /^animate-([a-z-]+)$/.exec(utility)?.[1];
  if (name === undefined || name === 'none') return null;
  return keyframes.get(name) ?? BUILT_IN_KEYFRAMES[name] ?? [`unknown keyframes ${name}`];
}

/** The properties named by a CSS transition value: `opacity 120ms, translate var(--d, 80ms)`. */
function transitionValue(value: string): string[] {
  return splitTop(value, ',')
    .map((part) => part.trim().split(/\s+/)[0] ?? '')
    .filter((p) => p !== '' && p !== 'none');
}

const stripComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '');
// Prose in a comment ("the older transition") is not a class; a URL's // is not a comment.
const stripScriptComments = (text: string): string =>
  stripComments(text).replace(/(^|[^:])\/\/.*$/gm, '$1');

/** @keyframes by name, plus Tailwind theme `--animate-x: name …` aliases. */
export function keyframesOf(css: string): Map<string, string[]> {
  const text = stripComments(css);
  const found = new Map<string, string[]>();
  for (const m of text.matchAll(/@keyframes\s+([\w-]+)\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)) {
    const props = [...(m[2] ?? '').matchAll(/([a-z-]+)\s*:/g)]
      .map((p) => p[1] ?? '')
      .filter((p) => !KEYFRAME_TIMING.has(p));
    found.set(m[1] ?? '', props);
  }
  for (const m of text.matchAll(/--animate-([\w-]+)\s*:\s*([\w-]+)/g)) {
    const target = found.get(m[2] ?? '');
    if (target !== undefined) found.set(m[1] ?? '', target);
  }
  return found;
}

/** CSS `transition` and `transition-property` declarations, with the file they sit in. */
function cssTransitions(css: Source): string[] {
  const props: string[] = [];
  for (const m of stripComments(css.text).matchAll(
    /(?:^|[;{\s])transition(?:-property)?\s*:\s*([^;}]+)/g,
  ))
    props.push(...transitionValue(m[1] ?? ''));
  return props;
}

describe('motion performance (REQ-356)', () => {
  const sources = files(/\.(ts|tsx)$/);
  const css = files(/\.css$/);
  const keyframes = new Map(css.flatMap((f) => [...keyframesOf(f.text)]));

  it('REQ-356: every transition and animation in the console source moves only rule 3 properties', () => {
    const bad: string[] = [];
    for (const { path, text } of sources) {
      for (const utility of utilities(stripScriptComments(text))) {
        for (const p of moved(utility, keyframes) ?? [])
          if (!allowed(p)) bad.push(`${path}: ${utility} moves ${p}`);
      }
    }
    for (const [name, props] of keyframes)
      for (const p of props) if (!ALLOWED.has(p)) bad.push(`@keyframes ${name} moves ${p}`);
    for (const file of css)
      for (const p of cssTransitions(file))
        if (!allowed(p)) bad.push(`${file.path}: transition on ${p}`);
    expect(bad).toEqual([]);
  });

  it('REQ-356: scripts animate only through src/motion, never by a style or element.animate', () => {
    const bad: string[] = [];
    const skipped: string[] = [];
    for (const { path, text } of sources) {
      if (path.startsWith('motion/')) {
        skipped.push(path);
        continue;
      }
      if (/\.animate\(/.test(text)) bad.push(`${path}: element.animate`);
      if (/\.style\.(transition|animation)\w*\s*=/.test(text))
        bad.push(`${path}: style.transition`);
      if (/\b(transition|animation)(Property|Name)?\s*:\s*['"`]/.test(text))
        bad.push(`${path}: inline transition or animation`);
    }
    // src/motion must be found and skipped, so a path mismatch can't quietly flag or miss it.
    expect(skipped).toContain('motion/animate.ts');
    expect(bad).toEqual([]);
  });

  it('REQ-356: the check sees through apostrophes, variants, brackets and every way of spelling a transition', () => {
    const kf = keyframesOf(
      '/* x: height */ @keyframes grow { from { height: 0; animation-timing-function: ease } } @keyframes fade { to { opacity: 0 } } @theme { --animate-soft: fade 1s; }',
    );
    expect(kf.get('grow')).toEqual(['height']);
    expect(kf.get('soft')).toEqual(['opacity']);
    const found = (text: string) => utilities(text).flatMap((u) => moved(u, kf) ?? []);
    // A stray apostrophe before a class string.
    expect(found("// the brand's spinner\n<i className='hover:transition-all' />")).toEqual([
      'all',
    ]);
    expect(found('<i className="motion-safe:animate-[spin_1.6s_steps(8)_infinite]" />')).toEqual([
      'transform',
    ]);
    expect(found('<i className="!transition-[height] md:block" />')).toEqual(['height']);
    expect(found('<i className="[transition:height_200ms]" />')).toEqual(['height']);
    expect(found('<i className="[animation:grow_1s]" />')).toEqual(['height']);
    expect(found('<i className="animate-soft" />')).toEqual(['opacity']);
    const scanned = (text: string) => found(stripScriptComments(text));
    expect(scanned('// the older transition\n/* a view transition */ const a = 1;')).toEqual([]);
    expect(scanned("<a href='https://x.org' className='transition-all' />")).toEqual(['all']);
    expect(found('<i className="transition-discrete" />')).toEqual([
      'unknown utility transition-discrete',
    ]);
    expect(transitionValue('opacity var(--d, 80ms), translate 1s')).toEqual([
      'opacity',
      'translate',
    ]);
  });
});
