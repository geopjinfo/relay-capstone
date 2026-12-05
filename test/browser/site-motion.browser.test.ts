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

  it('REQ-394: a how-it-works clip draws its frames in order as it scrolls into view', async () => {
    const page = await open('no-preference');
    const frames = ['#how-test .f1', '#how-test .f4'];
    for (const f of frames) expect(await opacity(page, f)).toBeLessThan(1);
    await page.locator('#how-test .clip').evaluate((el) => {
      el.scrollIntoView({ block: 'start' });
    });
    for (const f of frames) await expect.poll(() => opacity(page, f)).toBe(1);
    await page.close();
  }, 60_000);

  it('REQ-394: under reduced motion every clip shows its final frame', async () => {
    const page = await open('reduce');
    for (const step of ['#how-build', '#how-test', '#how-run']) {
      for (const f of ['.f1', '.f2', '.f3', '.f4']) {
        expect(await opacity(page, `${step} ${f}`)).toBe(1);
      }
    }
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
