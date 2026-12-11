import { readFileSync } from 'node:fs';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { consoleAssets, loadConsoleAssets } from '../../src/console-assets.js';
import type { AdminController } from '../../src/controllers/admin-controller.js';
import { createChatController } from '../../src/controllers/chat-controller.js';
import type { GatewayService } from '../../src/services/gateway-service.js';

const silent = pino({ level: 'silent' });
const apps: { close(): Promise<unknown> }[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

const gateway: GatewayService = {
  chat: () => Promise.resolve({ status: 500, headers: {}, body: {} }),
};
const admin: AdminController = {
  requests: () => Promise.resolve({ status: 200, body: { requests: [], next_cursor: null } }),
  usage: () => Promise.resolve({ status: 200, body: {} }),
  capture: () => Promise.resolve({ status: 404, body: {} }),
  setCapture: () => Promise.resolve({ status: 404, body: {} }),
  removeCapture: () => Promise.resolve({ status: 404, body: {} }),
  content: () => Promise.resolve({ status: 404, body: {} }),
};

function appWith(withAdmin: boolean, withConsole = withAdmin) {
  const app = buildApp({
    logger: silent,
    chat: createChatController(gateway),
    ...(withAdmin ? { admin } : {}),
    ...(withConsole ? { console: loadConsoleAssets() } : {}),
  });
  apps.push(app);
  return app;
}

const page = readFileSync(new URL('../../console/index.html', import.meta.url), 'utf8');

describe('REQ-531: ops console', () => {
  it('REQ-531: serves the page and its one script with a strict CSP and no caching', async () => {
    const app = appWith(true);
    for (const [url, type] of [
      ['/console', 'text/html; charset=utf-8'],
      ['/console/app.js', 'text/javascript; charset=utf-8'],
    ] as const) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(200);
      expect(res.headers['content-type'], url).toBe(type);
      expect(res.headers['x-content-type-options'], url).toBe('nosniff');
      expect(res.headers['referrer-policy'], url).toBe('no-referrer');
      expect(res.headers['cache-control'], url).toBe('no-store');
      const csp = String(res.headers['content-security-policy']).split('; ');
      expect(csp, url).toEqual([
        "default-src 'none'",
        "script-src 'self'",
        expect.stringMatching(/^style-src 'sha256-[A-Za-z0-9+/]+=*'$/),
        "connect-src 'self'",
        "img-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
      ]);
    }
    expect((await app.inject({ method: 'GET', url: '/console' })).body).toBe(page);
  });

  it('REQ-531: without the admin routes neither console route exists, even with the page loaded', async () => {
    for (const app of [appWith(false), appWith(false, true)])
      for (const url of ['/console', '/console/app.js'])
        expect((await app.inject({ method: 'GET', url })).statusCode, url).toBe(404);
  });

  it('REQ-531: the page holds no inline script, handler or style attribute', () => {
    expect([...page.matchAll(/<script\b[^>]*>/g)].map((m) => m[0])).toEqual([
      '<script type="module" src="/console/app.js">',
    ]);
    expect(page).not.toMatch(/\son[a-z]+=/i);
    expect(page).not.toMatch(/style="/);
  });

  it('REQ-531: a page with no style block or two is refused at startup', () => {
    expect(() => consoleAssets('<html></html>', '')).toThrow(/exactly one <style>/);
    expect(() => consoleAssets('<style>a{}</style><style>b{}</style>', '')).toThrow(
      /exactly one <style>/,
    );
  });
});
