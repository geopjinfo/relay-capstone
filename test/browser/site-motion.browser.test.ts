import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serveSite, type SiteServer } from './support/site-server.js';

// Landing motion in a real browser (REQ-399): scroll-driven reveals that follow the scroll
// position, a static page under reduced motion, and nothing that loops.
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
  const page = await browser.newPage({ reducedMotion, viewport: { width: 1280, height: 720 } });
  await page.goto(site.url);
  return page;
}

const opacity = (page: Page, selector: string): Promise<number> =>
  page.locator(selector).evaluate((el) => Number.parseFloat(getComputedStyle(el).opacity));

describe('landing motion (REQ-399)', () => {
  it('REQ-399: an answer below the fold settles in as it scrolls into view', async () => {
    const page = await open('no-preference');
    expect(await opacity(page, '#faq-self-host')).toBeLessThan(1);
    await page.locator('#faq-self-host').scrollIntoViewIfNeeded();
    await page.evaluate(() => {
      window.scrollBy(0, 400);
    });
    await expect.poll(() => opacity(page, '#faq-self-host')).toBe(1);
    await page.close();
  }, 60_000);

  it('REQ-399: under reduced motion everything is shown as it is', async () => {
    const page = await open('reduce');
    expect(await opacity(page, '#faq-self-host')).toBe(1);
    expect(await opacity(page, '#proof-show')).toBe(1);
    await page.close();
  }, 60_000);

  it('REQ-399: no animation on the page repeats, and the page loads no script', async () => {
    const page = await open('no-preference');
    const timings = await page.evaluate(() =>
      document
        .getAnimations()
        .map((a) => a.effect?.getComputedTiming().iterations ?? Number.POSITIVE_INFINITY),
    );
    expect(timings.length).toBeGreaterThan(0);
    for (const iterations of timings) expect(iterations).toBe(1);
    expect(await page.locator('script').count()).toBe(0);
    await page.close();
  }, 60_000);
});
