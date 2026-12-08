import { readFileSync, readdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONSOLE_CSP } from '../../apps/api/src/console.js';

// The top bar's Trace in Chromium with the console's built stylesheet (REQ-305): it plots itself
// unless motion is cut, by the device or by Appearance's Motion setting (ADR-0005 rule 6, REQ-348).
const ASSETS = fileURLToPath(new URL('../../apps/console/dist/assets/', import.meta.url));
const stylesheet = (): string => {
  const name = readdirSync(ASSETS).find((f) => /^index-[\w-]+\.css$/.test(f));
  if (name === undefined) throw new Error('build the console first: no index CSS in dist/assets');
  return readFileSync(`${ASSETS}${name}`, 'utf8');
};

// The classes TraceMark puts on the plotted mark; the component test pins them to the component.
const MARK = `<svg class="trace-plot" viewBox="0 0 48 48" width="20" height="20">
  <path id="line" pathLength="1" d="M12 32H24V24H36V21" fill="none" stroke="currentColor"/>
  <rect id="current" class="trace-current" x="32.5" y="12.5" width="7" height="7"/>
</svg>`;

let server: Server | undefined;
let browser: Browser | undefined;
let origin = '';

beforeAll(async () => {
  const css = stylesheet();
  server = createServer((req, res) => {
    if (req.url === '/console.css') {
      res.writeHead(200, { 'content-type': 'text/css' }).end(css);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': CONSOLE_CSP });
    res.end(
      `<!doctype html><html lang="en"><title>t</title><link rel="stylesheet" href="/console.css"><body>${MARK}</body></html>`,
    );
  });
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  origin = `http://127.0.0.1:${String(address.port)}`;
  browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((resolve) =>
    server?.close(() => {
      resolve();
    }),
  );
});

type Device = 'reduce' | 'no-preference';
type Setting = 'system' | 'full' | 'reduced';

/** The animation names on the line and the current step, for one device and Motion setting. */
async function animations(device: Device, setting: Setting): Promise<string[]> {
  if (browser === undefined) throw new Error('not started');
  const p = await browser.newPage({ reducedMotion: device });
  await p.goto(`${origin}/`);
  await p.waitForLoadState('networkidle');
  const names = await p.evaluate((motion) => {
    // The console sets data-motion only for a choice other than System (REQ-348).
    if (motion !== 'system') document.documentElement.dataset.motion = motion;
    return ['line', 'current'].map((id) => {
      const el = document.getElementById(id);
      return el === null ? 'missing' : getComputedStyle(el).animationName;
    });
  }, setting);
  await p.close();
  return names;
}

describe('Trace mark in a browser (REQ-305)', () => {
  it.each<[Device, Setting, string[]]>([
    ['no-preference', 'system', ['trace-plot', 'trace-arrive']],
    ['no-preference', 'full', ['trace-plot', 'trace-arrive']],
    ['no-preference', 'reduced', ['none', 'none']],
    ['reduce', 'system', ['none', 'none']],
    ['reduce', 'full', ['trace-plot', 'trace-arrive']],
    ['reduce', 'reduced', ['none', 'none']],
  ])(
    'REQ-305: with the device at %s and Motion at %s, the mark animates %j',
    async (device, setting, want) => {
      expect(await animations(device, setting)).toEqual(want);
    },
    30_000,
  );
});
