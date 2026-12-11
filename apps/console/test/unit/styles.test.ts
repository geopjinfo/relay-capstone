import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { compile } from 'tailwindcss';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BUTTON_VARIANTS, type ButtonVariant } from '../../src/components/button.js';

const consoleDir = fileURLToPath(new URL('../..', import.meta.url));
const read = (file: string): string =>
  readFileSync(join(consoleDir, 'src/styles', file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const tokensCss = read('tokens.css');
const globalCss = read('global.css');

type Theme = 'light' | 'dark';
type Tokens = ReadonlyMap<string, string>;

/** The `--name: #hex;` declarations inside the first block that `opener` starts. */
function block(css: string, opener: RegExp): Tokens {
  const start = opener.exec(css);
  expect(start, String(opener)).not.toBeNull();
  const from = (start?.index ?? 0) + (start?.[0].length ?? 0);
  const body = css.slice(from, css.indexOf('}', from));
  const map = new Map<string, string>();
  for (const m of body.matchAll(/(--[a-z-]+):\s*(#[0-9a-f]{6});/g)) {
    const [, name, value] = m;
    if (name !== undefined && value !== undefined) map.set(name, value);
  }
  return map;
}

const LIGHT = block(tokensCss, /^:root \{/m);
const DARK_SYSTEM = block(tokensCss, /:root:not\(\[data-theme='light'\]\) \{/);
const DARK_CHOSEN = block(tokensCss, /:root\[data-theme='dark'\] \{/);
const THEMES: Record<Theme, Tokens> = { light: LIGHT, dark: DARK_SYSTEM };

// The more-contrast layer (REQ-309): two light copies and four dark ones, by their openers.
const MORE_LIGHT = [
  block(tokensCss, /@media \(prefers-contrast: more\) \{\s*:root \{/),
  block(tokensCss, /^:root\[data-contrast='more'\] \{/m),
];
const MORE_DARK = [
  block(tokensCss, /@media \(prefers-contrast: more\) \{\s*:root:not\(\[data-theme='light'\]\) \{/),
  block(tokensCss, /:root\[data-contrast='more'\]:not\(\[data-theme='light'\]\) \{/),
  block(tokensCss, /@media \(prefers-contrast: more\) \{\s*:root\[data-theme='dark'\] \{/),
  block(tokensCss, /^:root\[data-theme='dark'\]\[data-contrast='more'\] \{/m),
];
const MORE: Record<Theme, Tokens> = {
  light: new Map([...LIGHT, ...(MORE_LIGHT[0] ?? [])]),
  dark: new Map([...DARK_SYSTEM, ...(MORE_DARK[0] ?? [])]),
};

function token(theme: Theme, name: string): string {
  const value = THEMES[theme].get(name);
  if (value === undefined) throw new Error(`${name} is not defined in the ${theme} theme`);
  return value;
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

const pairRatio = (theme: Theme, fg: string, bg: string): number =>
  contrast(token(theme, fg), token(theme, bg));

/** global.css's base layer as flat rules, the Tailwind imports and @theme block left out. */
function baseRules(): { selector: string; body: string }[] {
  const at = globalCss.indexOf('@layer base {');
  expect(at).toBeGreaterThan(-1);
  const inner = globalCss.slice(at + '@layer base {'.length, globalCss.lastIndexOf('}'));
  return [...inner.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => ({
    selector: (m[1] ?? '').trim(),
    body: m[2] ?? '',
  }));
}

/*
 * Brand direction C's role contrast table (brand.md section 4, "Contrast, roles"): the pair,
 * the WCAG minimum it must meet, and the ratio the brand computed for light and for dark.
 */
const ROLE_PAIRS: [fg: string, bg: string, min: number, light: number, dark: number][] = [
  ['--fg', '--bg', 4.5, 17.92, 18.84],
  ['--fg', '--surface', 4.5, 17.92, 17.16],
  ['--fg', '--subtle', 4.5, 16.29, 14.35],
  ['--fg-muted', '--bg', 4.5, 7.6, 13.25],
  ['--fg-muted', '--surface', 4.5, 7.6, 12.07],
  ['--fg-muted', '--subtle', 4.5, 6.9, 10.09],
  ['--fg-subtle', '--bg', 4.5, 5.04, 7.69],
  ['--fg-subtle', '--surface', 4.5, 5.04, 7.0],
  ['--fg-subtle', '--subtle', 4.5, 4.58, 5.86],
  ['--link', '--bg', 4.5, 5.5, 13.08],
  ['--link', '--surface', 4.5, 5.5, 11.91],
  ['--link', '--subtle', 4.5, 5.0, 9.96],
  ['--on-primary', '--primary', 4.5, 17.92, 18.84],
  ['--on-primary', '--primary-hover', 4.5, 14.99, 15.77],
  ['--border-strong', '--bg', 3, 5.04, 3.9],
  ['--border-strong', '--surface', 3, 5.04, 3.56],
  ['--focus', '--bg', 3, 5.5, 13.08],
  ['--secondary', '--surface', 3, 5.5, 8.19],
  ['--accent', '--surface', 3, 5.5, 8.19],
  ['--on-solid', '--success-solid', 4.5, 4.76, 9.79],
  ['--success-text', '--surface', 4.5, 6.71, 12.47],
  ['--success-text', '--success-subtle', 4.5, 6.15, 12.16],
  ['--on-solid', '--warning-solid', 4.5, 7.32, 9.05],
  ['--warning-text', '--surface', 4.5, 10.27, 11.9],
  ['--warning-text', '--warning-subtle', 4.5, 9.27, 11.85],
  ['--on-solid', '--danger-solid', 4.5, 5.58, 8.83],
  ['--danger-text', '--surface', 4.5, 7.87, 11.82],
  ['--danger-text', '--danger-subtle', 4.5, 7.09, 11.96],
  ['--on-solid', '--info-solid', 4.5, 4.93, 9.56],
  ['--info-text', '--surface', 4.5, 6.98, 12.35],
  ['--info-text', '--info-subtle', 4.5, 6.35, 12.12],
];

/*
 * Brand C's run-status chip table: text on chip, then dot on surface, each light then dark.
 */
const CHIPS: [status: string, light: number, dark: number, dotLight: number, dotDark: number][] = [
  ['queued', 9.0, 11.95, 3.35, 8.49],
  ['running', 8.91, 12.12, 4.93, 8.7],
  ['waiting-approval', 9.12, 11.87, 5.14, 8.4],
  ['succeeded', 8.82, 12.16, 4.76, 8.92],
  ['failed', 9.75, 11.96, 5.58, 8.05],
  ['cancelled', 9.06, 11.96, 3.37, 8.53],
];

/*
 * Every hex in brand C's role-token and chip tables, light and dark, copied from the brand
 * document. A ratio can't pin a colour (--hover and --border are in no pair, and a shifted
 * colour can keep its ratio), so the values themselves are compared too.
 */
const BRAND_C: Record<Theme, Record<string, string>> = {
  light: {
    '--bg': '#ffffff',
    '--surface': '#ffffff',
    '--subtle': '#f3f4f6',
    '--hover': '#e5e6e9',
    '--border': '#e5e6e9',
    '--border-strong': '#6d6f72',
    '--fg': '#16171a',
    '--fg-muted': '#525457',
    '--fg-subtle': '#6d6f72',
    '--primary': '#16171a',
    '--primary-hover': '#252729',
    '--on-primary': '#ffffff',
    '--accent': '#7a4ecf',
    '--link': '#7a4ecf',
    '--secondary': '#7a4ecf',
    '--focus': '#7a4ecf',
    '--success-solid': '#05844b',
    '--success-text': '#036a3b',
    '--success-subtle': '#e3fbea',
    '--warning-solid': '#7e4a03',
    '--warning-text': '#603702',
    '--warning-subtle': '#fff1e4',
    '--danger-solid': '#c52b30',
    '--danger-text': '#a50c1c',
    '--danger-subtle': '#fef0ee',
    '--info-solid': '#017a9b',
    '--info-text': '#05617c',
    '--info-subtle': '#e6f7fe',
    '--status-queued-fg': '#3d434b',
    '--status-queued-bg': '#f2f3f6',
    '--status-queued-dot': '#858d99',
    '--status-running-fg': '#004a5f',
    '--status-running-bg': '#e6f7fe',
    '--status-running-dot': '#017a9b',
    '--status-waiting-approval-fg': '#583d01',
    '--status-waiting-approval-bg': '#fff2dd',
    '--status-waiting-approval-dot': '#906606',
    '--status-succeeded-fg': '#00502b',
    '--status-succeeded-bg': '#e3fbea',
    '--status-succeeded-dot': '#05844b',
    '--status-failed-fg': '#800312',
    '--status-failed-bg': '#fef0ee',
    '--status-failed-dot': '#c52b30',
    '--status-cancelled-fg': '#414245',
    '--status-cancelled-bg': '#f3f3f4',
    '--status-cancelled-dot': '#8a8c90',
  },
  dark: {
    '--bg': '#0a0b0e',
    '--surface': '#16171a',
    '--subtle': '#252729',
    '--hover': '#252729',
    '--border': '#252729',
    '--border-strong': '#6d6f72',
    '--fg': '#f9fafc',
    '--fg-muted': '#d2d4d7',
    '--fg-subtle': '#a0a2a5',
    '--primary': '#f9fafc',
    '--primary-hover': '#e5e6e9',
    '--on-primary': '#0a0b0e',
    '--accent': '#b9a1fe',
    '--link': '#d7ccfe',
    '--secondary': '#b9a1fe',
    '--focus': '#d7ccfe',
    '--success-solid': '#69ca8f',
    '--success-text': '#a4e6bb',
    '--success-subtle': '#001f0d',
    '--warning-solid': '#ed9f4b',
    '--warning-text': '#ffc894',
    '--warning-subtle': '#261301',
    '--danger-solid': '#fe8e86',
    '--danger-text': '#fec4be',
    '--danger-subtle': '#360003',
    '--info-solid': '#58c1e7',
    '--info-text': '#9ce0fb',
    '--info-subtle': '#011c25',
    '--status-queued-fg': '#d0d4dc',
    '--status-queued-bg': '#16181d',
    '--status-queued-dot': '#acb3be',
    '--status-running-fg': '#9ce0fb',
    '--status-running-bg': '#011c25',
    '--status-running-dot': '#58c1e7',
    '--status-waiting-approval-fg': '#f4ce90',
    '--status-waiting-approval-bg': '#231600',
    '--status-waiting-approval-dot': '#dda949',
    '--status-succeeded-fg': '#a4e6bb',
    '--status-succeeded-bg': '#001f0d',
    '--status-succeeded-dot': '#69ca8f',
    '--status-failed-fg': '#fec4be',
    '--status-failed-bg': '#360003',
    '--status-failed-dot': '#fe8e86',
    '--status-cancelled-fg': '#d3d4d7',
    '--status-cancelled-bg': '#18181a',
    '--status-cancelled-dot': '#b1b3b6',
  },
};

/* Text on a solid status fill: not in the brand's role table, chosen in D-297 to reproduce its ratios. */
const ON_SOLID: Record<Theme, string> = { light: '#ffffff', dark: '#0a0b0e' };

/*
 * The overview chart's series (REQ-248, D-412, D-2286): not in the brand's tables, chosen with a
 * colour-vision check so each pair that touches in the stack (failed, waiting, succeeded, other)
 * stays apart under each deficiency in both themes. Other is a deliberate neutral grey.
 */
const CHART: Record<Theme, Record<string, string>> = {
  light: {
    '--chart-other': '#878b93',
    '--chart-succeeded': '#1f6e44',
    '--chart-waiting': '#b58114',
    '--chart-failed': '#c52b30',
  },
  dark: {
    '--chart-other': '#80858e',
    '--chart-succeeded': '#4cb57c',
    '--chart-waiting': '#a06c12',
    '--chart-failed': '#e8746f',
  },
};

describe('console design tokens (brand C, REQ-240)', () => {
  it('REQ-240: the dark theme is the same whether the system or the page chooses it', () => {
    expect(DARK_SYSTEM.size).toBeGreaterThan(40);
    expect([...DARK_CHOSEN]).toEqual([...DARK_SYSTEM]);
  });

  it.each(['light', 'dark'] as const)('REQ-240: every %s token is the brand C value', (theme) => {
    const {
      '--on-solid': onSolid,
      '--chart-other': chartOther,
      '--chart-succeeded': chartSucceeded,
      '--chart-waiting': chartWaiting,
      '--chart-failed': chartFailed,
      ...all
    } = Object.fromEntries(THEMES[theme]);
    // Step category hues are REQ-510's own pairs, checked in their describe below.
    const rest = Object.fromEntries(Object.entries(all).filter(([k]) => !k.startsWith('--cat-')));
    expect(rest).toEqual(BRAND_C[theme]);
    expect(onSolid).toBe(ON_SOLID[theme]);
    expect({
      '--chart-other': chartOther,
      '--chart-succeeded': chartSucceeded,
      '--chart-waiting': chartWaiting,
      '--chart-failed': chartFailed,
    }).toEqual(CHART[theme]);
  });

  it.each(['light', 'dark'] as const)(
    'REQ-248: each %s chart series reaches 3:1 against the surface (WCAG 1.4.11)',
    (theme) => {
      for (const name of Object.keys(CHART[theme])) {
        expect(pairRatio(theme, name, '--surface'), name).toBeGreaterThanOrEqual(3);
      }
    },
  );

  it('REQ-240: light and dark define the same tokens', () => {
    expect([...DARK_SYSTEM.keys()].sort()).toEqual([...LIGHT.keys()].sort());
  });

  describe.each(['light', 'dark'] as const)('%s theme', (theme) => {
    it.each(ROLE_PAIRS)('REQ-240, REQ-084: %s on %s meets its minimum', (fg, bg, min, l, d) => {
      const ratio = pairRatio(theme, fg, bg);
      expect(ratio).toBeGreaterThanOrEqual(min);
      // The value brand.md computed, so a token can't drift from the approved table.
      expect(ratio).toBeCloseTo(theme === 'light' ? l : d, 2);
    });

    it.each(CHIPS)(
      'REQ-240: the %s chip is at least 4.5:1, its dot 3:1',
      (status, l, d, dotL, dotD) => {
        const ratio = pairRatio(theme, `--status-${status}-fg`, `--status-${status}-bg`);
        expect(ratio).toBeCloseTo(theme === 'light' ? l : d, 2);
        expect(ratio).toBeGreaterThanOrEqual(4.5);
        const dot = pairRatio(theme, `--status-${status}-dot`, '--surface');
        expect(dot).toBeCloseTo(theme === 'light' ? dotL : dotD, 2);
        expect(dot).toBeGreaterThanOrEqual(3);
      },
    );
  });
});

describe('theme engine (REQ-309)', () => {
  it('REQ-309: light is designed first: the plain :root block is the light theme', () => {
    expect(tokensCss.indexOf(':root {')).toBeLessThan(tokensCss.indexOf('@media'));
    expect(LIGHT.get('--bg')).toBe('#ffffff');
    expect(/^:root \{[^}]*color-scheme: light;/m.test(tokensCss)).toBe(true);
  });

  it('REQ-309: dark follows the system unless the page says light, and is complete', () => {
    expect(tokensCss).toMatch(
      /@media \(prefers-color-scheme: dark\) \{\s*:root:not\(\[data-theme='light'\]\) \{/,
    );
    expect([...DARK_SYSTEM.keys()].sort()).toEqual([...LIGHT.keys()].sort());
    expect([...DARK_CHOSEN]).toEqual([...DARK_SYSTEM]);
  });

  it('REQ-309: every copy of the more-contrast layer agrees, light with light and dark with dark', () => {
    const [light, ...lightCopies] = MORE_LIGHT;
    const [dark, ...darkCopies] = MORE_DARK;
    expect(light?.size).toBeGreaterThan(5);
    for (const copy of lightCopies) expect([...copy]).toEqual([...(light ?? [])]);
    for (const copy of darkCopies) expect([...copy]).toEqual([...(dark ?? [])]);
    // Same tokens in both, so a dark page under More never keeps a light value.
    expect([...(dark?.keys() ?? [])]).toEqual([...(light?.keys() ?? [])]);
  });

  describe.each(['light', 'dark'] as const)('%s theme with more contrast', (theme) => {
    it.each(ROLE_PAIRS)('REQ-309: %s on %s never has less contrast than standard', (fg, bg) => {
      const more = contrast(MORE[theme].get(fg) ?? '', MORE[theme].get(bg) ?? '');
      expect(more).toBeGreaterThanOrEqual(pairRatio(theme, fg, bg) - 0.005);
    });

    it.each(['--fg-muted', '--fg-subtle', '--link'])(
      'REQ-309: %s reaches 7:1 (WCAG AAA) on the page, surface and subtle fills',
      (fg) => {
        for (const bg of ['--bg', '--surface', '--subtle']) {
          const ratio = contrast(MORE[theme].get(fg) ?? '', MORE[theme].get(bg) ?? '');
          expect(ratio, `${fg} on ${bg}`).toBeGreaterThanOrEqual(7);
        }
      },
    );

    it('REQ-309: borders reach 3:1 (WCAG non-text) on every fill they sit on', () => {
      for (const border of ['--border', '--border-strong']) {
        for (const bg of ['--bg', '--surface', '--subtle', '--hover']) {
          const ratio = contrast(MORE[theme].get(border) ?? '', MORE[theme].get(bg) ?? '');
          expect(ratio, `${border} on ${bg}`).toBeGreaterThanOrEqual(3);
        }
      }
    });

    it('REQ-309: body, muted and subtle text stay three different tiers, in that order', () => {
      const fromBody = (name: string): number =>
        contrast(MORE[theme].get('--fg') ?? '', MORE[theme].get(name) ?? '');
      expect(fromBody('--fg-muted')).toBeGreaterThan(1.1);
      expect(fromBody('--fg-subtle')).toBeGreaterThan(fromBody('--fg-muted'));
    });
  });
});

describe('console buttons (REQ-240)', () => {
  /** The token behind one Tailwind colour utility, e.g. `hover:bg-primary-hover`. */
  function colour(classes: string, prefix: string): string | undefined {
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\:]/g, '\\$&');
    const m = new RegExp(`(?:^|\\s)${escaped}-([a-z-]+)(?=\\s|$)`).exec(classes);
    const name = m?.[1];
    return name === undefined || name === 'transparent' ? undefined : `--${name}`;
  }

  const VARIANTS: ButtonVariant[] = [
    'primary',
    'secondary',
    'ghost',
    'destructive',
    'success',
    'link',
  ];

  it('REQ-240: there are exactly six variants', () => {
    expect(Object.keys(BUTTON_VARIANTS).sort()).toEqual([...VARIANTS].sort());
  });

  describe.each(['light', 'dark'] as const)('%s theme', (theme) => {
    it.each(VARIANTS)(
      'REQ-240, REQ-084: %s text is at least 4.5:1 at rest and on hover',
      (variant) => {
        const classes = BUTTON_VARIANTS[variant];
        const fg = colour(classes, 'text');
        expect(fg, variant).toBeDefined();
        // A transparent button sits on the page or a panel, so it must read on both.
        const rest = colour(classes, 'bg');
        const grounds = rest === undefined ? ['--bg', '--surface', '--subtle'] : [rest];
        const hover = colour(classes, 'hover:bg');
        if (hover !== undefined) grounds.push(hover);
        for (const bg of grounds) {
          expect(pairRatio(theme, fg ?? '', bg), `${variant} on ${bg}`).toBeGreaterThanOrEqual(4.5);
        }
      },
    );

    it('REQ-240: the secondary outline reaches 3:1 against the page (WCAG 1.4.11)', () => {
      const border = colour(BUTTON_VARIANTS.secondary, 'border');
      expect(border).toBe('--border-strong');
      expect(pairRatio(theme, '--border-strong', '--bg')).toBeGreaterThanOrEqual(3);
    });
  });
});

/*
 * The graded REQ-084 checks. Their names are pinned in test/graded-test-ids.txt (REQ-204), so
 * they keep their v1 titles; each now checks both themes.
 */
describe('console styles', () => {
  // Text colours that inherit onto a background set elsewhere; rules setting both are below.
  const TEXT_PAIRS: [string, string][] = [
    ['--fg', '--bg'],
    ['--fg', '--surface'],
    ['--fg', '--subtle'],
    ['--link', '--bg'],
    ['--link', '--surface'],
    ['--danger-text', '--danger-subtle'],
    ['--success-text', '--success-subtle'],
    ['--warning-text', '--warning-subtle'],
    ['--on-primary', '--primary'],
    ['--fg-subtle', '--subtle'],
    ['--primary', '--bg'],
  ];

  it.each(TEXT_PAIRS)('REQ-084: %s on %s is at least 4.5:1', (fg, bg) => {
    for (const theme of ['light', 'dark'] as const) {
      expect(pairRatio(theme, fg, bg), theme).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('REQ-084: the contrast check itself matches known values', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrast('#767676', '#ffffff')).toBeCloseTo(4.54, 2);
  });

  it('REQ-084: the focus ring and field borders reach 3:1 against the page (WCAG 1.4.11)', () => {
    // --border is a hairline for panels and tables, far below 3:1, so fields must not use it.
    const input = baseRules().find((r) => r.selector === 'input');
    expect(input?.body).toMatch(/border:\s*1px solid var\(--border-strong\)/);
    for (const theme of ['light', 'dark'] as const) {
      for (const name of ['--focus', '--border-strong']) {
        for (const ground of ['--bg', '--surface']) {
          expect(pairRatio(theme, name, ground), `${theme} ${name}`).toBeGreaterThanOrEqual(3);
        }
      }
    }
  });

  it('REQ-240: every var() and colour utility names a defined token', () => {
    const used = [...globalCss.matchAll(/var\((--[a-z-]+)\)/g)]
      .map((m) => m[1] ?? '')
      .filter((name) => !name.startsWith('--font-'));
    const themed = [...globalCss.matchAll(/--color-[a-z-]+:\s*var\((--[a-z-]+)\)/g)].map(
      (m) => m[1] ?? '',
    );
    // Colours are hex tokens; elevation and scrim (REQ-303) are tokens with other values.
    const declared = new Set([...tokensCss.matchAll(/(--[a-z-]+):/g)].map((m) => m[1] ?? ''));
    for (const name of themed) expect(LIGHT.has(name), name).toBe(true);
    for (const name of used) expect(declared.has(name), name).toBe(true);
    // Each colour utility a button uses is one of the @theme names above.
    const utilities = new Set(themed.map((t) => t.slice(2)));
    for (const classes of Object.values(BUTTON_VARIANTS)) {
      for (const m of classes.matchAll(/(?:^|\s)(?:[a-z]+:)*(?:text|bg|border)-([a-z-]+)/g)) {
        const name = m[1] ?? '';
        if (name === 'transparent' || /^(x|y|t|b|l|r)$/.test(name)) continue;
        expect(utilities.has(name), name).toBe(true);
      }
    }
  });

  it("REQ-240: Tailwind's stock palette is off, so only brand colours exist", async () => {
    // Compile global.css with Tailwind itself and ask for stock and brand classes by name.
    const entry = join(consoleDir, 'src/styles/global.css');
    const require = createRequire(join(consoleDir, 'package.json'));
    const compiler = await compile(readFileSync(entry, 'utf8'), {
      base: dirname(entry),
      loadStylesheet: (id: string, base: string) => {
        const path =
          id === 'tailwindcss' ? require.resolve('tailwindcss/index.css') : join(base, id);
        return Promise.resolve({ path, base: dirname(path), content: readFileSync(path, 'utf8') });
      },
    });
    const out = compiler.build(['bg-blue-500', 'text-white', 'border-gray-200', 'bg-primary']);
    expect(out).not.toMatch(/\.(bg-blue-500|text-white|border-gray-200)\b/);
    expect(out).toMatch(/\.bg-primary\s*\{/);
  });

  it('REQ-084: buttons, fields and links are at least 24 by 24 px', () => {
    const rules = baseRules();
    const floor = rules.find((r) => /min-height:\s*24px/.test(r.body));
    expect(floor?.body).toMatch(/min-width:\s*24px/);
    const selectors = (floor?.selector ?? '').split(',').map((s) => s.trim());
    expect(selectors).toEqual(expect.arrayContaining(['button', 'input', 'a']));
    // Min sizes do nothing on an inline box, so every link rule must take it out of inline.
    const linkDisplays = rules
      .filter((r) => r.selector.split(',').some((s) => /(^|\s)a$/.test(s.trim())))
      .flatMap((r) => [...r.body.matchAll(/display:\s*([a-z-]+)/g)].map((m) => m[1]));
    expect(linkDisplays.length).toBeGreaterThan(0);
    for (const display of linkDisplays) expect(display).toMatch(/^inline-(block|flex)$/);
    expect(rules.find((r) => r.selector === 'a')?.body).toMatch(/display:\s*inline-block/);
  });

  it('REQ-084: every focusable control shows a visible focus ring', () => {
    const focus = baseRules().find((r) => r.selector === ':focus-visible');
    expect(focus?.body).toMatch(/outline:\s*3px solid var\(--focus\)/);
    // Nothing may switch the ring off, in shorthand or longhand, here or on a button.
    for (const source of [globalCss, ...Object.values(BUTTON_VARIANTS)]) {
      expect(source).not.toMatch(/outline(-style)?:\s*none/);
      expect(source).not.toMatch(/outline(-width)?:\s*0(px|rem|em)?\s*[;}]/);
      expect(source).not.toMatch(/\boutline-(none|hidden|0)\b/);
    }
  });

  it('REQ-084: the selected step button is styled apart from the rest', () => {
    const pressed = baseRules().find((r) => r.selector === "button[aria-pressed='true']");
    expect(pressed?.body).toMatch(/border:\s*2px solid/);
    expect(pressed?.body).toMatch(/background:\s*var\(--bg\)/);
  });

  it('REQ-084: every rule that sets both a text and a background colour is at least 4.5:1', () => {
    const both = baseRules()
      .map((r) => ({
        selector: r.selector,
        fg: /(?:^|[;\s])color:\s*var\((--[a-z-]+)\)/.exec(r.body)?.[1],
        bg: /background:\s*var\((--[a-z-]+)\)/.exec(r.body)?.[1],
      }))
      .filter((r) => r.fg !== undefined && r.bg !== undefined);
    expect(both.length).toBeGreaterThan(8);
    for (const theme of ['light', 'dark'] as const) {
      for (const r of both) {
        const ratio = pairRatio(theme, r.fg ?? '', r.bg ?? '');
        expect(ratio, `${theme} ${r.selector}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('REQ-084: nothing is sticky or fixed, so no header or banner can hide the focused control', () => {
    expect(globalCss).not.toMatch(/position:\s*(sticky|fixed)/);
    for (const classes of Object.values(BUTTON_VARIANTS)) {
      expect(classes).not.toMatch(/\b(sticky|fixed)\b/);
    }
  });
});

describe('brand C tokens (REQ-301)', () => {
  /*
   * Brand C's eleven-step ramps (brand.md section 4, "Ramps"), 50 to 950. Every role and chip
   * token is a step on one of them, so a token can only change by picking another step.
   */
  // prettier-ignore
  const RAMPS: Record<string, string[]> = {
    neutral: ['#f9fafc', '#f3f4f6', '#e5e6e9', '#d2d4d7', '#a0a2a5', '#6d6f72', '#525457', '#3e4043', '#252729', '#16171a', '#0a0b0e'],
    brand: ['#faf9fe', '#f4f1ff', '#e8e2ff', '#d7ccfe', '#b9a1fe', '#976ef1', '#7a4ecf', '#6337af', '#4b2788', '#31195c', '#1d0b3a'],
    success: ['#f1fef5', '#e3fbea', '#c8f3d5', '#a4e6bb', '#69ca8f', '#1ea662', '#05844b', '#036a3b', '#00502b', '#00351b', '#001f0d'],
    warning: ['#fff9f4', '#fff1e4', '#fee0c4', '#ffc894', '#ed9f4b', '#c67707', '#9d5d03', '#7e4a03', '#603702', '#412301', '#261301'],
    danger: ['#fff8f8', '#fef0ee', '#ffddda', '#fec4be', '#fe8e86', '#e9504d', '#c52b30', '#a50c1c', '#800312', '#570309', '#360003'],
    info: ['#f5fbfe', '#e6f7fe', '#c5eeff', '#9ce0fb', '#58c1e7', '#089ac3', '#017a9b', '#05617c', '#004a5f', '#01313f', '#011c25'],
    'status-queued': ['#f9fafc', '#f2f3f6', '#e3e6ec', '#d0d4dc', '#acb3be', '#858d99', '#686f7b', '#525863', '#3d434b', '#282c31', '#16181d'],
    'status-waiting-approval': ['#fef9f1', '#fff2dd', '#fce3ba', '#f4ce90', '#dda949', '#b68103', '#906606', '#735102', '#583d01', '#3b2700', '#231600'],
    'status-cancelled': ['#fafafa', '#f3f3f4', '#e5e6e8', '#d3d4d7', '#b1b3b6', '#8a8c90', '#6d6f72', '#56585b', '#414245', '#2a2b2d', '#18181a'],
  };
  // running, succeeded and failed reuse the info, success and danger ramps in brand C.
  const RAMP_OF: [prefix: RegExp, ramps: string[]][] = [
    [/^--status-queued-/, ['status-queued']],
    [/^--status-running-/, ['info']],
    [/^--status-waiting-approval-/, ['status-waiting-approval']],
    [/^--status-succeeded-/, ['success']],
    [/^--status-failed-/, ['danger']],
    [/^--status-cancelled-/, ['status-cancelled']],
    [/^--success-/, ['success']],
    [/^--warning-/, ['warning']],
    [/^--danger-/, ['danger']],
    [/^--info-/, ['info']],
    [/^--(accent|link|secondary|focus)$/, ['brand']],
    [/^--/, ['neutral']],
  ];
  // White is the light canvas, the chart series are D-412's colour-vision picks, and the
  // step category hues are REQ-510's muted pairs.
  const OFF_RAMP = new Set(['#ffffff']);
  const CHART_TOKENS = new Set(Object.keys(CHART.light));

  it.each(['light', 'dark'] as const)(
    'REQ-301: every %s token is a step on its brand C ramp',
    (theme) => {
      for (const [name, value] of THEMES[theme]) {
        if (CHART_TOKENS.has(name) || name.startsWith('--cat-') || OFF_RAMP.has(value)) continue;
        const ramps = RAMP_OF.find(([prefix]) => prefix.test(name))?.[1] ?? [];
        const steps = ramps.flatMap((r) => RAMPS[r] ?? []);
        expect(steps, `${theme} ${name} ${value}`).toContain(value);
      }
    },
  );

  it.each(['light', 'dark'] as const)(
    'REQ-309: every %s more-contrast token is a step on its brand C ramp',
    (theme) => {
      for (const [name, value] of theme === 'light'
        ? (MORE_LIGHT[0] ?? [])
        : (MORE_DARK[0] ?? [])) {
        const ramps = RAMP_OF.find(([prefix]) => prefix.test(name))?.[1] ?? [];
        const steps = ramps.flatMap((r) => RAMPS[r] ?? []);
        expect(steps, `${theme} ${name} ${value}`).toContain(value);
      }
    },
  );

  it('REQ-301: every token has a Tailwind colour utility, and every utility a token', () => {
    const themed = new Map(
      [...globalCss.matchAll(/--color-([a-z-]+):\s*var\((--[a-z-]+)\)/g)].map((m) => [
        m[1] ?? '',
        m[2] ?? '',
      ]),
    );
    for (const [utility, name] of themed) expect(`--${utility}`).toBe(name);
    expect([...themed.values()].sort()).toEqual([...LIGHT.keys()].sort());
  });
});

describe('brand C typography (REQ-302)', () => {
  it('REQ-795: the smallest step of the type scale is the 11/16 brand caption, as a utility', async () => {
    const css = await compiled(['text-2xs']);
    expect(css).toMatch(/\.text-2xs\s*\{[^}]*font-size:\s*(?:11px|var\(--text-2xs\))/);
    expect(globalCss).toMatch(/--text-2xs:\s*11px;/);
    expect(globalCss).toMatch(/--text-2xs--line-height:\s*16px;/);
  });

  async function compiled(classes: string[]): Promise<string> {
    const entry = join(consoleDir, 'src/styles/global.css');
    const require = createRequire(join(consoleDir, 'package.json'));
    const compiler = await compile(readFileSync(entry, 'utf8'), {
      base: dirname(entry),
      loadStylesheet: (id: string, base: string) => {
        const path =
          id === 'tailwindcss' ? require.resolve('tailwindcss/index.css') : join(base, id);
        return Promise.resolve({ path, base: dirname(path), content: readFileSync(path, 'utf8') });
      },
    });
    return compiler.build(classes);
  }

  it('REQ-302: numbers in tables use tabular figures, so columns line up', () => {
    const table = baseRules().find((r) => r.selector.split(',').some((s) => s.trim() === 'table'));
    expect(table?.body).toMatch(/font-variant-numeric:\s*tabular-nums/);
  });

  it('REQ-302: label-caps is an UPPERCASE 11/16 mono label in the Developer view', async () => {
    const css = await compiled(['label-caps']);
    const rule = /\.label-caps\s*\{([\s\S]*?)\n\s*\}/.exec(css)?.[1] ?? '';
    expect(rule).toMatch(/font-family:\s*var\(--font-mono\)/);
    expect(rule).toMatch(/font-size:\s*11px/);
    expect(rule).toMatch(/line-height:\s*16px/);
    expect(rule).toMatch(/letter-spacing:\s*0\.06em/);
    expect(rule).toMatch(/text-transform:\s*uppercase/);
  });

  it('REQ-302: label-caps turns into a sentence-case sans label in the Simple view', async () => {
    const css = await compiled(['label-caps']);
    // Tailwind leaves the rule nested here; the Vite build flattens it to the same selector.
    const simple =
      /:where\(:root\[data-view=["']?simple["']?\]\)\s+(?:&|\.label-caps)\s*\{([^}]*)\}/.exec(css);
    expect(simple).not.toBeNull();
    const body = simple?.[1] ?? '';
    expect(body).toMatch(/font-family:\s*var\(--font-sans\)/);
    expect(body).toMatch(/text-transform:\s*none/);
    expect(body).toMatch(/letter-spacing:\s*0(;|\s*$)/m);
  });

  it('REQ-302: ids, keys, error codes and durations are set in Plex Mono', () => {
    const src = (f: string): string => readFileSync(join(consoleDir, 'src/components', f), 'utf8');
    expect(src('id-cell.tsx')).toMatch(/className="font-mono"/);
    expect(src('duration.tsx')).toMatch(/font-mono tabular-nums/);
    expect(src('step-inspector.tsx')).toMatch(/font-mono[^>]*>\{step\.idempotency_key\}/);
    expect(src('step-inspector.tsx')).toMatch(/"font-mono">\{step\.error\.code\}/);
    const base = baseRules().find((r) => /\bcode\b/.test(r.selector) && /\bpre\b/.test(r.selector));
    expect(base?.body).toMatch(/font-family:\s*var\(--font-mono\)/);
  });

  it('REQ-302: no component spells out an uppercase mono label instead of label-caps', () => {
    const files = ['components', 'routes'].flatMap((dir) =>
      readdirSync(join(consoleDir, 'src', dir))
        .filter((f) => f.endsWith('.tsx') || f.endsWith('.ts'))
        .map((f) => join(consoleDir, 'src', dir, f)),
    );
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      for (const m of source.matchAll(/(['"`])([^'"`]*)\1/g)) {
        const classes = (m[2] ?? '').split(/\s+/);
        const handRolled = classes.includes('uppercase') && classes.includes('font-mono');
        expect(handRolled, `${file}: ${m[2] ?? ''}`).toBe(false);
      }
    }
  });
});

describe('brand C shape, borders, elevation and focus (REQ-303)', () => {
  /** Every `--name: value;` in the first block `opener` starts, whatever the value. */
  function declarations(css: string, opener: RegExp): Map<string, string> {
    const start = opener.exec(css);
    const from = (start?.index ?? 0) + (start?.[0].length ?? 0);
    const body = css.slice(from, css.indexOf('}', from));
    return new Map(
      [...body.matchAll(/(--[a-z-]+):\s*([^;]+);/g)].map((m) => [m[1] ?? '', (m[2] ?? '').trim()]),
    );
  }
  const light = declarations(tokensCss, /^:root \{/m);
  const darkSystem = declarations(tokensCss, /:root:not\(\[data-theme='light'\]\) \{/);
  const darkChosen = declarations(tokensCss, /:root\[data-theme='dark'\] \{/);

  const sourceFiles = ['components', 'routes', 'app'].flatMap((dir) =>
    readdirSync(join(consoleDir, 'src', dir))
      .filter((f) => /\.tsx?$/.test(f))
      .map((f) => join(consoleDir, 'src', dir, f)),
  );
  // Comments dropped, so prose like "rounded toward zero" isn't read as a class.
  const sources = sourceFiles.map((file) => ({
    file,
    text: readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, ''),
  }));

  it('REQ-303: corners are 2 px, and 4 px only on dialogs', () => {
    for (const m of globalCss.matchAll(/border-radius:\s*([^;]+);/g)) {
      expect(m[1]).toMatch(/^(2px|var\(--radius-(control|dialog)\))$/);
    }
    for (const { file, text } of sources) {
      for (const m of text.matchAll(/\brounded(-[a-z0-9[\]-]+)?\b/g)) {
        expect(['-control', '-dialog'], `${file}: ${m[0]}`).toContain(m[1]);
      }
      // A modal's popup is a dialog; everything else (tooltip, menu, card) stays at 2 px.
      // className can follow other props, so take the whole opening tag.
      // A class list from the shared frame (REQ-795) is checked where it's defined.
      for (const m of text.matchAll(
        /<\w*Dialog\.Popup\b[\s\S]*?className=(?:\{?"([^"]*)"|\{(\w+))/g,
      )) {
        if (m[2] === 'dialogPopup' || m[2] === 'SHEET_POPUP') continue;
        expect(m[1] ?? '', file).toMatch(/\brounded-dialog\b/);
      }
      // The shared dialog frame (REQ-795) is the one place a dialog's classes live outside one.
      if (/rounded-dialog/.test(text) && !file.endsWith('components/dialog-frame.ts')) {
        expect(text, file).toMatch(/Dialog\.Popup/);
      }
    }
  });

  it('REQ-303: popovers have a ring and a soft shadow in light, and a ring only in dark', () => {
    expect(light.get('--elevation-popover')).toMatch(/^0 0 0 1px var\(--border\), 0 8px 24px /);
    expect(darkSystem.get('--elevation-popover')).toBe('0 0 0 1px var(--border)');
    expect(darkChosen.get('--elevation-popover')).toBe(darkSystem.get('--elevation-popover'));
    expect(globalCss).toMatch(/--shadow-popover:\s*var\(--elevation-popover\);/);
    // Elevation comes from that token only: no hand-written shadow values in components.
    for (const { file, text } of sources) {
      expect(text, file).not.toMatch(/shadow-\[|\bshadow-(xs|sm|md|lg|xl|2xl|inner)\b/);
    }
  });

  it('REQ-303: dialogs dim the page with the scrim token, in both themes', () => {
    for (const map of [light, darkSystem, darkChosen]) {
      expect(map.get('--scrim')).toMatch(/^rgb\(\d+ \d+ \d+ \/ 0\.\d+\)$/);
    }
    // Stock colours are switched off (REQ-240), so a class like bg-black/40 draws nothing.
    for (const { file, text } of sources) {
      expect(text, file).not.toMatch(/\bbg-(black|white)\b/);
      for (const m of text.matchAll(/Dialog\.Backdrop\s+className="([^"]*)"/g)) {
        expect(m[1], file).toMatch(/\bscrim\b/);
      }
    }
  });

  it('REQ-303: the dotted grid is one utility, and the Simple view turns it off', () => {
    const rule = /@utility dot-grid \{([\s\S]*?)\n\}/.exec(globalCss)?.[1] ?? '';
    expect(rule).toMatch(/radial-gradient\(var\(--border\) 1px, transparent 1px\)/);
    expect(rule).toMatch(/background-size:\s*16px 16px/);
    expect(rule).toMatch(/:where\(:root\[data-view='simple'\]\) & \{\s*background-image:\s*none;/);
    for (const { file, text } of sources) expect(text, file).not.toMatch(/radial-gradient/);
  });

  it('REQ-303: the focus ring is the ultraviolet focus token, outside the control', () => {
    const focus = baseRules().find((r) => r.selector === ':focus-visible');
    // 3 px, not the brand sheet's 2 px: REQ-084 already holds the console to 3 px (ADR-0003).
    expect(focus?.body).toMatch(/outline:\s*3px solid var\(--focus\)/);
    expect(focus?.body).toMatch(/outline-offset:\s*2px/);
    expect(LIGHT.get('--focus')).toBe(LIGHT.get('--accent'));
  });
});

describe('step category hues (REQ-510)', () => {
  const CATEGORIES = ['trigger', 'ai', 'condition', 'approval', 'app', 'code', 'wait', 'end'];
  const THEME_NAMES: readonly Theme[] = ['light', 'dark'];

  /** HSL hue in degrees, or null for a grey. */
  function hue(hex: string): number | null {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
    if (r === undefined || g === undefined || b === undefined) return null;
    const max = Math.max(r, g, b);
    const d = max - Math.min(r, g, b);
    if (d === 0) return null;
    const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return (h * 60 + 360) % 360;
  }
  const apart = (a: number, b: number): number => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));

  it('REQ-510: each category label reaches 4.5:1 on its tile and its icon 3:1 on the card', () => {
    for (const theme of THEME_NAMES) {
      for (const c of CATEGORIES) {
        const fg = `--cat-${c}-fg`;
        expect(pairRatio(theme, fg, `--cat-${c}-bg`), `${theme} ${c}`).toBeGreaterThanOrEqual(4.5);
        expect(pairRatio(theme, fg, '--surface'), `${theme} ${c}`).toBeGreaterThanOrEqual(3);
        expect(pairRatio(theme, fg, '--subtle'), `${theme} ${c}`).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it('REQ-510: the dark blocks agree on every category token', () => {
    for (const c of CATEGORIES) {
      for (const part of ['fg', 'bg']) {
        const name = `--cat-${c}-${part}`;
        expect(DARK_CHOSEN.get(name), name).toBe(DARK_SYSTEM.get(name));
      }
    }
  });

  it('REQ-510: ultraviolet stays reserved, so no category hue sits near the accent', () => {
    for (const theme of THEME_NAMES) {
      const reserved = ['--accent', '--link', '--focus', '--secondary'].map((t) => token(theme, t));
      const accentHue = hue(token(theme, '--accent')) ?? 0;
      for (const c of CATEGORIES) {
        for (const part of ['fg', 'bg']) {
          const value = token(theme, `--cat-${c}-${part}`);
          expect(reserved, `${theme} ${c}`).not.toContain(value);
          const h = hue(value);
          if (h !== null) expect(apart(h, accentHue), `${theme} ${c}`).toBeGreaterThanOrEqual(30);
        }
      }
    }
  });
});

describe('canvas labels (REQ-512)', () => {
  const canvasCss = readFileSync(join(consoleDir, 'src/builder/canvas.css'), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  );
  const rule = (selector: string): string => {
    const at = canvasCss.indexOf(`${selector} {`);
    expect(at, selector).toBeGreaterThanOrEqual(0);
    return canvasCss.slice(at, canvasCss.indexOf('}', at));
  };
  const tokenOf = (body: string, prop: string): string => {
    const m = new RegExp(`(?:^|[\\s;{])${prop}:\\s*var\\((--[a-z-]+)\\)`).exec(body);
    expect(m, prop).not.toBeNull();
    return m?.[1] ?? '';
  };

  it('REQ-512: edge labels (Approved, Rejected, branch names) sit on the canvas colour at 4.5:1', () => {
    const fg = tokenOf(rule('.graph-canvas .react-flow__edge-text'), 'fill');
    const bg = tokenOf(rule('.graph-canvas .react-flow__edge-textbg'), 'fill');
    for (const theme of ['light', 'dark'] as const)
      expect(pairRatio(theme, fg, bg), theme).toBeGreaterThanOrEqual(4.5);
  });

  it.each(['.graph-pill', '.graph-failure'])(
    'REQ-512: %s text keeps 4.5:1 on its own background',
    (selector) => {
      const body = rule(selector);
      const fg = tokenOf(body, 'color');
      const bg = tokenOf(body, 'background');
      for (const theme of ['light', 'dark'] as const)
        expect(pairRatio(theme, fg, bg), theme).toBeGreaterThanOrEqual(4.5);
    },
  );
  it('REQ-437: the Admin section fade is cut with the rest of the motion', () => {
    const rule = /\.section-fade \{([\s\S]*?)\n\}/.exec(globalCss)?.[1] ?? '';
    expect(rule).toMatch(/animation: section-fade/);
    expect(rule).toMatch(/@variant motion-cut \{\s*animation: none;/);
  });
});
