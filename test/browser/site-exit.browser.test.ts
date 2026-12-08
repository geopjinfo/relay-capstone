import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { claimProblems } from '../../apps/console/src/copy/copy.js';
import { serveSite, type SiteServer } from './support/site-server.js';

// The landing page's exit checks (G7h, D-1832): no CSP violation while it plays, it reads in
// full with JavaScript off, with motion on or reduced, and every sentence a visitor can read on
// the built pages, head tags included, passes the brand claims check (REQ-307).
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

interface Options {
  readonly js: boolean;
  readonly reducedMotion: 'reduce' | 'no-preference';
  readonly path?: string;
}

async function open(options: Options): Promise<Page> {
  if (browser === undefined || site === undefined) throw new Error('not started');
  const page = await browser.newPage({
    javaScriptEnabled: options.js,
    reducedMotion: options.reducedMotion,
    viewport: { width: 1280, height: 900 },
  });
  await page.goto(new URL(options.path ?? '/', site.url).href);
  return page;
}

// Text a visitor reads: headings, paragraphs, list items, terms, captions, summaries, labels.
const READABLE = 'main :is(h1, h2, h3, p, li, dt, dd, figcaption, summary, th, td, blockquote)';

/**
 * Scrolls the page top to bottom and answers the readable elements that were never fully shown
 * while on screen: hidden, or below full opacity (its own or an ancestor's) at every stop where
 * it sat in the middle of the viewport. Closed `<details>` bodies and the demo's live regions,
 * which only fill while a run plays, don't count. The scrolling is driven from here, not from a
 * page script, because with JavaScript off the page runs no timers or frames.
 */
async function neverShown(page: Page): Promise<string[]> {
  await page.evaluate((selector) => {
    document.querySelectorAll(selector).forEach((el, i) => {
      const counted =
        el.textContent.trim() !== '' &&
        el.closest('details:not([open]) > :not(summary)') === null &&
        el.closest('[data-demo="transcript"], [aria-live]') === null &&
        el.closest('[hidden]') === null;
      if (counted) el.setAttribute('data-read-check', String(i));
    });
  }, READABLE);
  // Marks each counted element seen once it is fully shown in the middle of the viewport.
  const look = (edge: number): Promise<void> =>
    page.evaluate((band) => {
      const vh = window.innerHeight;
      for (const el of document.querySelectorAll('[data-read-check]:not([data-read-seen])')) {
        const rect = el.getBoundingClientRect();
        const middle = rect.top + rect.height / 2;
        if (rect.width === 0 || rect.height === 0) continue;
        if (middle < vh * band || middle > vh * (1 - band)) continue;
        let opacity = 1;
        let visible = true;
        for (let node: Element | null = el; node !== null; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (style.visibility === 'hidden' || style.display === 'none') visible = false;
          opacity *= Number.parseFloat(style.opacity);
        }
        if (visible && opacity >= 0.999) el.setAttribute('data-read-seen', '');
      }
    }, edge);
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  const vh = page.viewportSize()?.height ?? 900;
  for (let y = 0; y <= height; y += vh / 4) {
    await page.evaluate((top) => {
      window.scrollTo(0, top);
    }, y);
    await page.waitForTimeout(30);
    await look(0.2);
  }
  // Anything that only ever sits near the top or bottom edge gets one last look at rest.
  await look(0);
  return page
    .locator('[data-read-check]:not([data-read-seen])')
    .evaluateAll((els) =>
      els.map((el) => `${el.tagName.toLowerCase()}: ${el.textContent.trim().slice(0, 60)}`),
    );
}

describe('landing page exit checks (G7h)', () => {
  it('REQ-390: no CSP violation while the page loads, scrolls and plays the demo', async () => {
    if (browser === undefined || site === undefined) throw new Error('not started');
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    // Registered before any page script, through CDP, so the policy doesn't block the listener.
    await page.addInitScript(() => {
      const found: string[] = [];
      Object.defineProperty(window, '__cspViolations', { value: found });
      document.addEventListener('securitypolicyviolation', (event) => {
        found.push(`${event.violatedDirective} ${event.blockedURI}`);
      });
    });
    const errors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });
    await page.goto(site.url);
    await neverShown(page);
    const play = page.getByRole('button', { name: 'Play' });
    await play.scrollIntoViewIfNeeded();
    await play.click();
    await expect
      .poll(() => page.locator('[data-demo="transcript"] li').count(), { timeout: 20_000 })
      .toBeGreaterThan(2);
    const violations: unknown = await page.evaluate(() => Reflect.get(window, '__cspViolations'));
    expect(violations).toEqual([]);
    expect(errors.filter((e) => /Content Security Policy/i.test(e))).toEqual([]);
    await page.close();
  }, 90_000);

  it.each([{ reducedMotion: 'no-preference' as const }, { reducedMotion: 'reduce' as const }])(
    'REQ-401: with JavaScript off and motion $reducedMotion, every section reads in full',
    async ({ reducedMotion }) => {
      const page = await open({ js: false, reducedMotion });
      expect(await neverShown(page)).toEqual([]);
      // Every section keeps its heading, and the demo says how to see it without a script.
      const headings = await page.locator('main section > h2').allInnerTexts();
      expect(headings.length).toBeGreaterThanOrEqual(8);
      expect(await page.locator('main noscript').count()).toBeGreaterThan(0);
      const templates = page.locator('#templates li:has(h3)');
      const total = await templates.count();
      expect(total).toBeGreaterThan(0);
      for (let i = 0; i < total; i += 1) expect(await templates.nth(i).isVisible()).toBe(true);
      await page.close();
    },
    90_000,
  );

  it('REQ-401: with JavaScript on, the page shows the same sections it shows without it', async () => {
    const on = await open({ js: true, reducedMotion: 'reduce' });
    const off = await open({ js: false, reducedMotion: 'reduce' });
    const headings = (page: Page) => page.locator('main section > h2').allInnerTexts();
    expect(await headings(off)).toEqual(await headings(on));
    await on.close();
    await off.close();
  }, 60_000);

  it.each(['/', '/proof.html'])(
    'REQ-307: every sentence a visitor reads on the built %s passes the claims check',
    async (path) => {
      const page = await open({ js: false, reducedMotion: 'reduce', path });
      const body = await page.locator('body').innerText();
      const attributes = await page.evaluate(() =>
        [
          ...document.querySelectorAll(
            'title, meta[name="description"], meta[property^="og:"], meta[name^="twitter:"], [alt], [aria-label], [title]',
          ),
        ].flatMap((el) =>
          el.tagName === 'TITLE'
            ? [el.textContent]
            : ['content', 'alt', 'aria-label', 'title']
                .map((name) => el.getAttribute(name) ?? '')
                .filter((v) => v !== '' && !/^https?:\/\//.test(v)),
        ),
      );
      const sentences = [...body.split('\n'), ...attributes]
        .flatMap((line) => line.split(/(?<=[.:?])\s+/))
        .map((s) => s.trim())
        .filter((s) => s !== '');
      expect(sentences.length).toBeGreaterThan(20);
      expect(sentences.flatMap((s) => claimProblems(s).map((why) => `"${s}": ${why}`))).toEqual([]);
      expect(sentences.join(' ')).not.toMatch(/sent once/i);
      await page.close();
    },
    60_000,
  );
});
