import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const consoleDir = fileURLToPath(new URL('../..', import.meta.url));
const css = readFileSync(join(consoleDir, 'src/styles/global.css'), 'utf8');

function tokens(): Map<string, string> {
  const map = new Map<string, string>();
  for (const m of css.matchAll(/(--[a-z-]+):\s*(#[0-9a-f]{6});/g)) {
    const [, name, value] = m;
    if (name !== undefined && value !== undefined) map.set(name, value);
  }
  return map;
}

/** WCAG 2.2 relative luminance and contrast ratio. */
function luminance(hex: string): number {
  const channel = (i: number): number => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
}

/** Every rule's selector with its declarations, comments stripped. */
function rules(): { selector: string; body: string }[] {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
  return [...plain.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => ({
    selector: (m[1] ?? '').trim(),
    body: m[2] ?? '',
  }));
}

describe('console styles', () => {
  // Colours that inherit onto a background set elsewhere; rules setting both are checked below.
  const pairs: [string, string][] = [
    ['--text', '--bg'],
    ['--text', '--surface'],
    ['--link', '--bg'],
    ['--link', '--surface'],
    ['--danger-text', '--danger-bg'],
    ['--ok-text', '--ok-bg'],
    ['--wait-text', '--wait-bg'],
    ['--button-text', '--button-bg'],
    ['--button-disabled-text', '--button-disabled-bg'],
    ['--button-bg', '--bg'],
  ];

  it.each(pairs)('REQ-084: %s on %s is at least 4.5:1', (fg, bg) => {
    const t = tokens();
    const a = t.get(fg);
    const b = t.get(bg);
    expect(a, fg).toBeDefined();
    expect(b, bg).toBeDefined();
    expect(contrast(a ?? '', b ?? '')).toBeGreaterThanOrEqual(4.5);
  });

  it('REQ-084: the focus ring and field borders reach 3:1 against the page (WCAG 1.4.11)', () => {
    const t = tokens();
    for (const name of ['--focus', '--border']) {
      expect(contrast(t.get(name) ?? '', t.get('--bg') ?? '')).toBeGreaterThanOrEqual(3);
    }
  });

  it('REQ-084: the contrast check itself matches known values', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrast('#767676', '#ffffff')).toBeCloseTo(4.54, 2);
  });

  it('REQ-084: buttons, fields and links are at least 24 by 24 px', () => {
    const floor = rules().find((r) => /min-height:\s*24px/.test(r.body));
    expect(floor?.body).toMatch(/min-width:\s*24px/);
    const selectors = (floor?.selector ?? '').split(',').map((s) => s.trim());
    expect(selectors).toEqual(expect.arrayContaining(['button', 'input', 'a']));
    // Min sizes do nothing on an inline box, so every link rule must take it out of inline.
    const linkDisplays = rules()
      .filter((r) => r.selector.split(',').some((s) => /(^|\s)a$/.test(s.trim())))
      .flatMap((r) => [...r.body.matchAll(/display:\s*([a-z-]+)/g)].map((m) => m[1]));
    expect(linkDisplays.length).toBeGreaterThan(0);
    for (const display of linkDisplays) expect(display).toMatch(/^inline-(block|flex)$/);
    const plain = rules().find((r) => r.selector === 'a');
    expect(plain?.body).toMatch(/display:\s*inline-block/);
  });

  it('REQ-084: every focusable control shows a visible focus ring', () => {
    const focus = rules().find((r) => r.selector === ':focus-visible');
    expect(focus?.body).toMatch(/outline:\s*3px solid var\(--focus\)/);
    // Nothing may switch the ring off, in shorthand or longhand.
    expect(css).not.toMatch(/outline(-style)?:\s*none/);
    expect(css).not.toMatch(/outline(-width)?:\s*0(px|rem|em)?\s*[;}]/);
    expect(css).not.toMatch(/outline:\s*0(px|rem|em)?\s*[;}]/);
  });

  it('REQ-084: the selected step button is styled apart from the rest', () => {
    const pressed = rules().find((r) => r.selector === "button[aria-pressed='true']");
    expect(pressed?.body).toMatch(/border:\s*2px solid/);
    expect(pressed?.body).toMatch(/background:\s*var\(--bg\)/);
  });

  it('REQ-084: every rule that sets both a text and a background colour is at least 4.5:1', () => {
    const t = tokens();
    const both = rules()
      .map((r) => ({
        selector: r.selector,
        fg: /(?:^|[;\s])color:\s*var\((--[a-z-]+)\)/.exec(r.body)?.[1],
        bg: /background:\s*var\((--[a-z-]+)\)/.exec(r.body)?.[1],
      }))
      .filter((r) => r.fg !== undefined && r.bg !== undefined);
    expect(both.length).toBeGreaterThan(5);
    for (const r of both) {
      const ratio = contrast(t.get(r.fg ?? '') ?? '', t.get(r.bg ?? '') ?? '');
      expect(ratio, r.selector).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('REQ-084: nothing is sticky or fixed, so no header or banner can hide the focused control', () => {
    expect(css).not.toMatch(/position:\s*(sticky|fixed)/);
  });
});
