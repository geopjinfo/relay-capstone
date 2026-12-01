import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONSOLE_CSP_STRICT } from '../../apps/api/src/console.js';
import { seo } from '../../apps/site/plugins/seo.js';
import { siteConfig } from '../../apps/site/vite.config.js';

// The landing page on a throttled phone (REQ-400): Lighthouse's mobile profile, a 412 px
// screen, 4x CPU slowdown and slow 4G (150 ms round trip, 1.6 Mbit/s down).
const SITE = fileURLToPath(new URL('../../apps/site/', import.meta.url));
const TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
};

declare global {
  interface Window {
    __lcp?: number;
    __cls?: number;
  }
}

let outDir = '';
let server: Server | undefined;
let url = '';
let browser: Browser | undefined;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'relay-site-perf-'));
  await build({
    ...siteConfig,
    plugins: [seo('http://127.0.0.1')],
    root: SITE,
    configFile: false,
    logLevel: 'silent',
    build: { ...siteConfig.build, outDir, emptyOutDir: true },
  });
  server = createServer((req, res) => {
    const path = normalize(new URL(req.url ?? '/', 'http://x').pathname).replace(/^\/+/, '');
    const file = join(outDir, path === '' ? 'index.html' : path);
    try {
      const body = readFileSync(file);
      res.writeHead(200, {
        'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
        'content-security-policy': CONSOLE_CSP_STRICT,
      });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  url = `http://127.0.0.1:${String(address.port)}/`;
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((resolve) => {
    if (server === undefined) resolve();
    else
      server.close(() => {
        resolve();
      });
  });
  rmSync(outDir, { recursive: true, force: true });
});

describe('landing page performance (REQ-400)', () => {
  it('REQ-400: on a throttled phone, LCP is under 1.5 s and nothing shifts', async () => {
    if (browser === undefined) throw new Error('browser not started');
    const context = await browser.newContext({
      viewport: { width: 412, height: 915 },
      deviceScaleFactor: 1,
      isMobile: true,
      hasTouch: true,
    });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 150,
      downloadThroughput: (1.6 * 1024 * 1024) / 8,
      uploadThroughput: (750 * 1024) / 8,
    });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    const violations: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') violations.push(msg.text());
    });
    await page.addInitScript(() => {
      window.__lcp = 0;
      window.__cls = 0;
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) window.__lcp = entry.startTime;
      }).observe({ type: 'largest-contentful-paint', buffered: true });
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          // LayoutShift isn't in the DOM types yet, so read its two fields by name.
          const value: unknown = 'value' in entry ? entry.value : 0;
          const input: unknown = 'hadRecentInput' in entry ? entry.hadRecentInput : false;
          if (input !== true && typeof value === 'number') {
            window.__cls = (window.__cls ?? 0) + value;
          }
        }
      }).observe({ type: 'layout-shift', buffered: true });
    });
    await page.goto(url, { waitUntil: 'load' });
    // Let late font swaps land, then read what the observers saw.
    await page.waitForTimeout(1000);
    const lcp = await page.evaluate(() => window.__lcp ?? 0);
    const cls = await page.evaluate(() => window.__cls ?? 0);
    expect(lcp).toBeGreaterThan(0);
    expect(lcp).toBeLessThan(1500);
    expect(cls).toBe(0);
    expect(violations).toEqual([]);
    await context.close();
  }, 60_000);
});
