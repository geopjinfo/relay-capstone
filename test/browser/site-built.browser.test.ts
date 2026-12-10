import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { claimProblems } from '../../apps/console/src/copy/copy.js';
import { serveSite, type SiteServer } from './support/site-server.js';

// The built landing page (G7h, D-1832): no CSP violation while it loads, scrolls and plays, and
// every sentence a visitor reads on the built pages passes the brand claims check (REQ-307). The
// source page's claims and its JS-off reading are checked in apps/site/test/unit/claims.test.ts
// and site-no-js.browser.test.ts; this file covers what only the build adds: the proof page and
// the head tags the SEO plugin writes.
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

describe('the built landing page (G7h)', () => {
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
    // Every reveal and lazy image on the way down, then the demo.
    const height = await page.evaluate(() => document.documentElement.scrollHeight);
    for (let y = 0; y <= height; y += 450) {
      await page.evaluate((top) => {
        window.scrollTo(0, top);
      }, y);
      await page.waitForTimeout(30);
    }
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

  // The legal pages (REQ-784) are read by the same check.
  it.each(['/', '/proof.html', '/terms.html', '/privacy.html', '/acceptable-use.html'])(
    'REQ-307: every sentence a visitor reads on the built %s, head tags included, passes the claims check',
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
