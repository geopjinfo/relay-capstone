import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONSOLE_CSP } from '../../apps/api/src/console.js';

// Every motion tier, a style.setProperty, an SVG SMIL animation and a React <ViewTransition>,
// served with the console's own CSP (REQ-349, ADR-0005). The libraries are measured to stay
// within default-src 'self'; this proves it on every upgrade.
const FIXTURE = fileURLToPath(
  new URL('../../apps/console/test/fixtures/motion-smoke/', import.meta.url),
);
const EXPECTED = [
  'mini animate',
  'style.setProperty',
  'react-mini useAnimate',
  'm.div exit',
  'ViewTransition',
  'SMIL',
];
const TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
};

declare global {
  interface Window {
    __motionSmoke?: string[];
    __cspViolations?: string[];
  }
}

let outDir = '';
let server: Server | undefined;
let url = '';
let browser: Browser | undefined;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'relay-motion-smoke-'));
  await build({
    root: FIXTURE,
    base: './',
    configFile: false,
    logLevel: 'silent',
    build: { outDir, emptyOutDir: true, assetsInlineLimit: 0, minify: true },
  });
  server = createServer((req, res) => {
    const path = normalize(new URL(req.url ?? '/', 'http://x').pathname).replace(/^\/+/, '');
    const file = join(outDir, path === '' ? 'index.html' : path);
    try {
      const body = readFileSync(file);
      res.writeHead(200, {
        'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
        'content-security-policy': CONSOLE_CSP,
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

describe('motion under the console CSP (REQ-349)', () => {
  it('REQ-349: every motion tier, setProperty, SMIL and ViewTransition run with zero CSP violations', async () => {
    if (browser === undefined) throw new Error('browser not started');
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') errors.push(msg.text());
    });
    await page.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener('securitypolicyviolation', (e) => {
        window.__cspViolations?.push(`${e.violatedDirective} ${e.blockedURI}`);
      });
    });
    await page.goto(url);
    await page.waitForFunction((n) => (window.__motionSmoke ?? []).length >= n, EXPECTED.length, {
      timeout: 10_000,
    });
    const steps = await page.evaluate(() => window.__motionSmoke ?? []);
    expect([...steps].sort()).toEqual([...EXPECTED].sort());
    expect(await page.evaluate(() => window.__cspViolations ?? [])).toEqual([]);
    expect(await page.evaluate(() => document.querySelectorAll('style').length)).toBe(0);
    expect(errors).toEqual([]);
    await page.close();
  }, 60_000);

  it('REQ-349: the same fixture with mode="popLayout" is caught, so the check can fail', async () => {
    if (browser === undefined) throw new Error('browser not started');
    const page = await browser.newPage();
    await page.addInitScript(() => {
      window.__cspViolations = [];
      document.addEventListener('securitypolicyviolation', (e) => {
        window.__cspViolations?.push(`${e.violatedDirective} ${e.blockedURI}`);
      });
    });
    await page.goto(`${url}?mode=popLayout`);
    await page.waitForFunction(() => (window.__cspViolations ?? []).length > 0, undefined, {
      timeout: 10_000,
    });
    const violations = await page.evaluate(() => window.__cspViolations ?? []);
    expect(violations.some((v) => v.startsWith('style-src'))).toBe(true);
    await page.close();
  }, 60_000);
});
