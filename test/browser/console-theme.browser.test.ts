import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

const tokens = readFileSync(
  fileURLToPath(new URL('../../apps/console/src/styles/tokens.css', import.meta.url)),
  'utf8',
);

// The device's colour scheme and contrast, the page's data-theme and data-contrast, and the
// muted text and link colours the cascade must land on.
const STANDARD_LIGHT = ['#ffffff', '#525457', '#7a4ecf'];
const MORE_LIGHT = ['#ffffff', '#252729', '#4b2788'];
const STANDARD_DARK = ['#0a0b0e', '#d2d4d7', '#d7ccfe'];
const MORE_DARK = ['#0a0b0e', '#f3f4f6', '#e8e2ff'];
const CASES: [
  scheme: 'light' | 'dark',
  contrast: 'no-preference' | 'more',
  page: Record<string, string>,
  expected: string[],
][] = [
  ['light', 'no-preference', { theme: 'system', contrast: 'system' }, STANDARD_LIGHT],
  ['dark', 'no-preference', { theme: 'system', contrast: 'system' }, STANDARD_DARK],
  ['light', 'more', { theme: 'system', contrast: 'system' }, MORE_LIGHT],
  ['dark', 'more', { theme: 'system', contrast: 'system' }, MORE_DARK],
  ['light', 'no-preference', { theme: 'system', contrast: 'more' }, MORE_LIGHT],
  ['dark', 'no-preference', { theme: 'system', contrast: 'more' }, MORE_DARK],
  ['light', 'no-preference', { theme: 'dark', contrast: 'more' }, MORE_DARK],
  ['light', 'more', { theme: 'dark', contrast: 'system' }, MORE_DARK],
  ['dark', 'more', { theme: 'light', contrast: 'system' }, MORE_LIGHT],
  ['dark', 'no-preference', { theme: 'light', contrast: 'more' }, MORE_LIGHT],
];

it('REQ-309: the theme follows the system or the choice, and More contrast applies in both themes', async () => {
  const browser = await chromium.launch();
  try {
    for (const [scheme, contrast, page, expected] of CASES) {
      const context = await browser.newContext({ colorScheme: scheme, contrast });
      const tab = await context.newPage();
      await tab.setContent(`<style>${tokens}</style><p>x</p>`);
      const got = await tab.evaluate((attrs) => {
        Object.assign(document.documentElement.dataset, attrs);
        const style = getComputedStyle(document.documentElement);
        return ['--bg', '--fg-muted', '--link'].map((n) => style.getPropertyValue(n).trim());
      }, page);
      expect(got, `${scheme} ${contrast} ${JSON.stringify(page)}`).toEqual(expected);
      await context.close();
    }
  } finally {
    await browser.close();
  }
});
