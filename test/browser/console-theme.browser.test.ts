import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

const tokens = readFileSync(
  fileURLToPath(new URL('../../apps/console/src/styles/tokens.css', import.meta.url)),
  'utf8',
);

// The page colour and every token the more-contrast layer moves, written out here rather than
// read from tokens.css, so a cascade-order mistake can't agree with itself.
const NAMES = [
  '--bg',
  '--fg-muted',
  '--fg-subtle',
  '--border',
  '--border-strong',
  '--accent',
  '--link',
  '--secondary',
  '--focus',
] as const;
// prettier-ignore
const EXPECTED = {
  light: ['#ffffff', '#525457', '#6d6f72', '#e5e6e9', '#6d6f72', '#7a4ecf', '#7a4ecf', '#7a4ecf', '#7a4ecf'],
  moreLight: ['#ffffff', '#252729', '#3e4043', '#6d6f72', '#3e4043', '#6337af', '#4b2788', '#6337af', '#4b2788'],
  dark: ['#0a0b0e', '#d2d4d7', '#a0a2a5', '#252729', '#6d6f72', '#b9a1fe', '#d7ccfe', '#b9a1fe', '#d7ccfe'],
  moreDark: ['#0a0b0e', '#e5e6e9', '#d2d4d7', '#a0a2a5', '#d2d4d7', '#d7ccfe', '#e8e2ff', '#d7ccfe', '#e8e2ff'],
};

type Scheme = 'light' | 'dark';
type DeviceContrast = 'no-preference' | 'more';
// `undefined` is the page before boot, with no attribute set yet.
const THEMES = [undefined, 'system', 'light', 'dark'] as const;
const CONTRASTS = [undefined, 'system', 'more'] as const;

function expected(
  scheme: Scheme,
  device: DeviceContrast,
  theme: (typeof THEMES)[number],
  contrast: (typeof CONTRASTS)[number],
): string[] {
  const dark = theme === 'dark' || (theme !== 'light' && scheme === 'dark');
  const more = contrast === 'more' || device === 'more';
  if (dark) return more ? EXPECTED.moreDark : EXPECTED.dark;
  return more ? EXPECTED.moreLight : EXPECTED.light;
}

it('REQ-309: every device and page combination lands on the right theme and contrast', async () => {
  const browser = await chromium.launch();
  let checked = 0;
  try {
    for (const scheme of ['light', 'dark'] as const) {
      for (const device of ['no-preference', 'more'] as const) {
        const context = await browser.newContext({ colorScheme: scheme, contrast: device });
        const tab = await context.newPage();
        await tab.setContent(`<style>${tokens}</style><p>x</p>`);
        for (const theme of THEMES) {
          for (const contrast of CONTRASTS) {
            const got = await tab.evaluate(
              ([t, c, names]) => {
                const root = document.documentElement;
                if (t === null) root.removeAttribute('data-theme');
                else root.dataset.theme = t;
                if (c === null) root.removeAttribute('data-contrast');
                else root.dataset.contrast = c;
                const style = getComputedStyle(root);
                return names.map((n) => style.getPropertyValue(n).trim());
              },
              [theme ?? null, contrast ?? null, [...NAMES]] as const,
            );
            const label = `${scheme} ${device} theme=${theme ?? 'unset'} contrast=${contrast ?? 'unset'}`;
            expect(got, label).toEqual(expected(scheme, device, theme, contrast));
            checked += 1;
          }
        }
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  expect(checked).toBe(48);
});
