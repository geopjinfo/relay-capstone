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
    // Scrolls so the clip's view timeline sits at `progress` of its cover range.
    const scrollTo = (progress: number) =>
      page.locator('#how-test .clip').evaluate((el, p) => {
        const top = el.getBoundingClientRect().top + window.scrollY;
        const vh = window.innerHeight;
        window.scrollTo(0, top - vh + p * (vh + el.getBoundingClientRect().height));
      }, progress);
    expect(await opacity(page, '#how-test .f1')).toBeLessThan(1);
    // Past the first frame's range, before the last one's starts.
    await scrollTo(0.32);
    await expect.poll(() => opacity(page, '#how-test .f1')).toBe(1);
    expect(await opacity(page, '#how-test .f4')).toBeLessThan(1);
    await scrollTo(0.6);
    await expect.poll(() => opacity(page, '#how-test .f4')).toBe(1);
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

  // The Trace mark's vertical offset from its laid-out place, in px (transform only).
  const lift = (page: Page): Promise<number> =>
    page
      .locator('.hero .trace')
      .evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).m42);

  it('REQ-399: the hero mark drifts against the scroll, by at most 12 px, as the hero leaves', async () => {
    const page = await open('no-preference');
    expect(await lift(page)).toBe(0);
    const height = await page.locator('.hero').evaluate((el) => el.getBoundingClientRect().height);
    await page.evaluate((h) => {
      window.scrollTo(0, h / 2);
    }, height);
    await expect.poll(() => lift(page)).toBeLessThan(-2);
    await page.evaluate(() => {
      window.scrollTo(0, 4000);
    });
    await expect.poll(() => lift(page)).toBe(-12);
    await page.close();
  }, 60_000);

  it('REQ-399: under reduced motion the hero mark stays where it is', async () => {
    const page = await open('reduce');
    await page.evaluate(() => {
      window.scrollTo(0, 300);
    });
    expect(await lift(page)).toBe(0);
    await page.close();
  }, 60_000);

  it('REQ-399: the crash story pins and walks its five steps as the section scrolls', async () => {
    const page = await open('no-preference');
    const rail = (n: number) =>
      page
        .locator(`.story-step-${String(n)}`)
        .evaluate((el) => Number.parseFloat(getComputedStyle(el, '::before').opacity));
    const scale = (selector: string) =>
      page.locator(selector).evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).a);
    // Scrolls so the section's contain range sits at `progress`.
    const scrollTo = (progress: number) =>
      page.locator('#story').evaluate((el, p) => {
        const top = el.getBoundingClientRect().top + window.scrollY;
        window.scrollTo(0, top + p * (el.getBoundingClientRect().height - window.innerHeight));
      }, progress);
    expect(await page.locator('.story-pin').evaluate((el) => getComputedStyle(el).position)).toBe(
      'sticky',
    );
    await scrollTo(0.1);
    await expect.poll(() => rail(1)).toBe(1);
    expect(await rail(4)).toBe(0);
    expect(await scale('.story-bar-retry')).toBe(0);
    // The pin holds the story in view while the page moves under it.
    expect(
      await page.locator('.story-pin').evaluate((el) => Math.round(el.getBoundingClientRect().top)),
    ).toBe(0);
    await scrollTo(0.7);
    await expect.poll(() => rail(4)).toBe(1);
    expect(await rail(1)).toBe(0);
    await scrollTo(1);
    await expect.poll(() => scale('.story-bar-retry')).toBe(1);
    expect(await opacity(page, '.story-result')).toBe(1);
    await page.close();
  }, 60_000);

  it('REQ-399: under reduced motion the crash story is a plain list beside a finished trace', async () => {
    const page = await open('reduce');
    expect(await page.locator('.story-pin').evaluate((el) => getComputedStyle(el).position)).toBe(
      'static',
    );
    for (const bar of ['trigger', 'ai', 'wait', 'lost', 'retry', 'email']) {
      expect(
        await page.locator(`.story-bar-${bar}`).evaluate((el) => getComputedStyle(el).transform),
      ).toBe('none');
    }
    expect(await opacity(page, '.story-result')).toBe(1);
    expect(await opacity(page, '.story-tag-crash')).toBe(1);
    await page.close();
  }, 60_000);

  it('REQ-399: a measured number counts up once in view, over the real figure, without moving it', async () => {
    const page = await open('no-preference');
    const target = '#measured-throughput-ten-workers .measured-figure';
    // Records, on the figure itself, each count copy added and each distinct box it had.
    await page.locator(target).evaluate((figure) => {
      const box = () => {
        const r = figure.getBoundingClientRect();
        return `${String(r.width)}x${String(r.height)}`;
      };
      figure.dataset.copies = '0';
      figure.dataset.boxes = box();
      new MutationObserver((records) => {
        for (const r of records) {
          for (const n of r.addedNodes) {
            if (n instanceof HTMLElement && n.classList.contains('count-shown')) {
              figure.dataset.copies = String(Number(figure.dataset.copies) + 1);
            }
          }
        }
        const seen = new Set((figure.dataset.boxes ?? '').split(' '));
        seen.add(box());
        figure.dataset.boxes = [...seen].join(' ');
      }).observe(figure, { subtree: true, childList: true, characterData: true });
    });
    await page.locator(target).scrollIntoViewIfNeeded();
    const data = (key: string) => page.locator(target).getAttribute(`data-${key}`);
    await expect.poll(() => data('copies')).toBe('3');
    await expect.poll(() => page.locator(`${target} .count-shown`).count()).toBe(0);
    // One box throughout: the count never moves the text around it.
    expect((await data('boxes'))?.split(' ')).toHaveLength(1);
    expect(await page.locator(target).innerText()).toBe(
      '81 to 85 runs/s peak, 0 duplicates in 19,726 runs',
    );
    await page.close();
  }, 60_000);

  it('REQ-399: under reduced motion the measured numbers never count', async () => {
    const page = await open('reduce');
    await page.locator('#measured-throughput-ten-workers').scrollIntoViewIfNeeded();
    await page.waitForTimeout(600);
    expect(await page.locator('.counting, .count-shown').count()).toBe(0);
    await page.close();
  }, 60_000);

  it('REQ-399: no animation on the page repeats, and the page loads only the demo script', async () => {
    const page = await open('no-preference');
    const timings = await page.evaluate(() =>
      document
        .getAnimations()
        .map((a) => a.effect?.getComputedTiming().iterations ?? Number.POSITIVE_INFINITY),
    );
    expect(timings.length).toBeGreaterThan(0);
    for (const iterations of timings) expect(iterations).toBe(1);
    // The live demo's module (REQ-392) is the page's one script.
    expect(await page.locator('script').count()).toBe(1);
    expect(await page.locator('script[type="module"][src^="/assets/"]').count()).toBe(1);
    await page.close();
  }, 60_000);
});
