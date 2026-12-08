import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serveSite, type SiteServer } from './support/site-server.js';

// The landing page's opt-in counting in a real browser (REQ-403): a click on a call to action
// pings the page's own origin, with no script, cookie or storage.
let on: SiteServer | undefined;
let off: SiteServer | undefined;
let browser: Browser | undefined;

beforeAll(async () => {
  [on, off] = await Promise.all([serveSite({ analytics: true }), serveSite()]);
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await Promise.all([on?.close(), off?.close()]);
});

async function open(site: SiteServer): Promise<{ page: Page; requests: string[] }> {
  if (browser === undefined) throw new Error('not started');
  const page = await browser.newPage();
  const requests: string[] = [];
  page.on('request', (r) => requests.push(r.url()));
  // The docs link leaves the site; answer it here so the test needs no network.
  await page.route('https://github.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: '<title>docs</title>' }),
  );
  await page.goto(site.url);
  return { page, requests };
}

async function settle(site: SiteServer, count: number): Promise<void> {
  for (let i = 0; i < 50 && site.hits.length < count; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('site analytics in a browser (REQ-403)', () => {
  it('REQ-403: on, following a call to action pings its same-origin hit path', async () => {
    if (on === undefined) throw new Error('not started');
    const { page, requests } = await open(on);
    // An in-page link counts too.
    await page.getByRole('link', { name: 'See it run' }).click();
    await settle(on, 1);
    await page.getByRole('link', { name: 'Read the docs' }).click();
    await page.waitForURL(/github\.com/);
    await settle(on, 2);
    expect(on.hits).toEqual(['/hit/cta/hero-see-it-run', '/hit/cta/hero-docs']);
    const origins = new Set(requests.map((u) => new URL(u).origin));
    origins.delete('https://github.com');
    expect([...origins]).toEqual([new URL(on.url).origin]);
    await page.close();
  });

  it('REQ-403: on, the page keeps no cookie or storage', async () => {
    if (on === undefined) throw new Error('not started');
    const { page } = await open(on);
    const stored = await page.evaluate(() => ({
      cookie: document.cookie,
      local: localStorage.length,
      session: sessionStorage.length,
      // The demo bundle (REQ-392) is the page's one script; analytics adds none and no inline code.
      scripts: [...document.scripts].map((s) =>
        s.src === '' ? 'inline' : new URL(s.src).pathname.replace(/-[\w-]+\.js$/, '.js'),
      ),
    }));
    expect(stored).toEqual({
      cookie: '',
      local: 0,
      session: 0,
      scripts: ['/assets/index.js'],
    });
    expect(await page.context().cookies()).toEqual([]);
    await page.close();
  });

  it('REQ-403: off, a click sends nothing back', async () => {
    if (off === undefined) throw new Error('not started');
    const { page } = await open(off);
    await page.getByRole('link', { name: 'Read the docs' }).click();
    await page.waitForURL(/github\.com/);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(off.hits).toEqual([]);
    await page.close();
  });
});
