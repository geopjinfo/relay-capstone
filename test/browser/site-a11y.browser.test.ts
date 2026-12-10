import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serveSite, type SiteServer } from './support/site-server.js';

// The landing page against WCAG 2.2 AA in a real browser (REQ-401), so colour contrast is
// measured on the rendered page in both themes. axe-core comes from the console's own pin.
const consoleRequire = createRequire(
  fileURLToPath(new URL('../../apps/console/package.json', import.meta.url)),
);
const AXE = readFileSync(consoleRequire.resolve('axe-core/axe.min.js'), 'utf8');
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

// The slice of axe-core's API the test calls; the package's types live with the console.
interface AxeRun {
  run(
    context: Document,
    options: object,
  ): Promise<{ violations: { id: string; nodes: { target: string[] }[] }[] }>;
}

declare global {
  interface Window {
    axe?: AxeRun;
  }
}

let site: SiteServer | undefined;
let browser: Browser | undefined;

beforeAll(async () => {
  site = await serveSite();
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await site?.close();
});

async function open(scheme: 'light' | 'dark', width = 1280, path = '/'): Promise<Page> {
  if (browser === undefined || site === undefined) throw new Error('not started');
  // CDP evaluation isn't subject to the page CSP, so axe runs without loosening it. Reduced
  // motion shows every section at full opacity, so axe measures all of it, not just the fold.
  const page = await browser.newPage({
    colorScheme: scheme,
    reducedMotion: 'reduce',
    viewport: { width, height: 900 },
  });
  await page.goto(new URL(path, site.url).href);
  await page.evaluate(() => document.fonts.ready);
  return page;
}

async function axeViolations(page: Page): Promise<string[]> {
  await page.evaluate(AXE);
  return page.evaluate(async (tags) => {
    const axe = window.axe;
    if (axe === undefined) throw new Error('axe did not load');
    const result = await axe.run(document, { runOnly: { type: 'tag', values: tags } });
    return result.violations.map(
      (v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`,
    );
  }, TAGS);
}

describe('landing page accessibility (REQ-401)', () => {
  it.each(['light', 'dark'] as const)(
    'REQ-401: axe finds no WCAG 2.2 AA issue in %s',
    async (scheme) => {
      for (const width of [1280, 375]) {
        const page = await open(scheme, width);
        expect(await axeViolations(page), `${scheme} at ${String(width)} px`).toEqual([]);
        await page.close();
      }
    },
    60_000,
  );

  it.each(['/terms.html', '/privacy.html', '/acceptable-use.html'])(
    'REQ-784: axe finds no WCAG 2.2 AA issue on %s in either theme',
    async (path) => {
      for (const scheme of ['light', 'dark'] as const) {
        for (const width of [1280, 375]) {
          const page = await open(scheme, width, path);
          expect(await axeViolations(page), `${scheme} at ${String(width)} px`).toEqual([]);
          await page.close();
        }
      }
    },
    60_000,
  );

  it('REQ-401: the first Tab shows the skip link, and it moves focus past the header', async () => {
    const page = await open('light');
    await page.keyboard.press('Tab');
    const skip = page.locator('a.skip');
    await expect.poll(() => skip.evaluate((el) => el === document.activeElement)).toBe(true);
    const box = await skip.boundingBox();
    expect(box?.x ?? -1).toBeGreaterThanOrEqual(0);
    await page.keyboard.press('Enter');
    // The fragment navigation can land after press() returns when the host is busy, so wait
    // for it rather than read the URL once.
    await expect.poll(() => new URL(page.url()).hash).toBe('#main');
    // main takes focus itself, so the next Tab starts inside it, past the header.
    await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe('MAIN');
    await page.close();
  }, 60_000);

  it('REQ-401: axe sees every section, with nothing faded out', async () => {
    const page = await open('light');
    const faded = await page.evaluate(
      () =>
        [...document.querySelectorAll('main *')].filter(
          (el) => Number.parseFloat(getComputedStyle(el).opacity) < 1,
        ).length,
    );
    expect(faded).toBe(0);
    await page.close();
  }, 60_000);

  it('REQ-401: every link shows a 3 px focus ring', async () => {
    const page = await open('light');
    const count = await page.locator('a').count();
    for (let i = 0; i < count; i += 1) {
      const link = page.locator('a').nth(i);
      await link.focus();
      const ring = await link.evaluate((el) => {
        const style = getComputedStyle(el);
        return `${style.outlineStyle} ${style.outlineWidth}`;
      });
      expect(ring, await link.innerText()).toBe('solid 3px');
    }
    await page.close();
  }, 60_000);

  it('REQ-401: nothing plays sound, and the page names its language', async () => {
    const page = await open('light');
    expect(await page.locator('audio, video[autoplay]:not([muted])').count()).toBe(0);
    expect(await page.getAttribute('html', 'lang')).toBe('en');
    await page.close();
  }, 60_000);
});
