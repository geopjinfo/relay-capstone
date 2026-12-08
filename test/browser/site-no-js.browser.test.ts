import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serveSite, type SiteServer } from './support/site-server.js';

// The landing page with JavaScript off (G7h exit): every section, the demo's transcript and
// every template card are there to read, with motion on or reduced. Only the controls that
// need the script stay hidden.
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

async function open(reducedMotion: 'reduce' | 'no-preference'): Promise<Page> {
  if (browser === undefined || site === undefined) throw new Error('not started');
  const context = await browser.newContext({
    javaScriptEnabled: false,
    reducedMotion,
    viewport: { width: 1280, height: 800 },
  });
  const page = await context.newPage();
  await page.goto(site.url);
  return page;
}

/** Text blocks in main that a reader can't see: hidden, empty boxes or faded out. */
function unreadable(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll('main :is(h1, h2, h3, p, li, figcaption, dt, dd, td, th)')]
      .filter((el) => el.textContent.trim() !== '')
      // Script-only controls are meant to stay away without JavaScript.
      .filter((el) => el.closest('[hidden], [data-demo="controls"], [aria-live]') === null)
      .filter((el) => {
        el.scrollIntoView({ block: 'center' });
        let faded = false;
        for (let at: Element | null = el; at !== null; at = at.parentElement) {
          if (Number.parseFloat(getComputedStyle(at).opacity) < 0.99) faded = true;
        }
        const box = el.getBoundingClientRect();
        return faded || box.width === 0 || box.height === 0;
      })
      .map((el) => `${el.tagName.toLowerCase()}: ${el.textContent.trim().slice(0, 60)}`),
  );
}

describe('landing page without JavaScript (G7h)', () => {
  it.each(['reduce', 'no-preference'] as const)(
    'REQ-390: with JavaScript off and motion %s, every section reads fully',
    async (motion) => {
      const page = await open(motion);
      // The demo script unhides its tabs, so hidden tabs show it never ran.
      expect(await page.locator('[data-demo="tabs"]').isVisible()).toBe(false);
      const headings = await page.getByRole('heading', { level: 2 }).allTextContents();
      expect(headings.length).toBeGreaterThanOrEqual(8);
      // The demo says it needs the script and leaves its transcript to read.
      // Playwright's text locators skip <noscript>, so the box is read directly.
      const hint = await page.evaluate(() => {
        const p = document.querySelector('.demo noscript p');
        const box = p?.getBoundingClientRect();
        return { text: p?.textContent.replace(/\s+/g, ' ').trim(), tall: (box?.height ?? 0) > 0 };
      });
      expect(hint).toEqual({
        text: 'The demo plays with JavaScript on. Without it, the transcript below is the whole run.',
        tall: true,
      });
      expect(await page.locator('[data-demo="controls"]').isVisible()).toBe(false);
      // Every template card shows; only the filter that needs the script is hidden.
      const cards = page.locator('.template-card');
      const count = await cards.count();
      expect(count).toBeGreaterThan(0);
      for (let i = 0; i < count; i += 1) expect(await cards.nth(i).isVisible()).toBe(true);
      expect(await page.locator('.template-filter').isVisible()).toBe(false);
      // Scroll reveals settle on scroll, not on a script.
      await expect.poll(() => unreadable(page), { timeout: 20_000 }).toEqual([]);
      await page.context().close();
    },
    90_000,
  );
});
