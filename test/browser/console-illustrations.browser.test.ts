import { readFileSync, readdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CONSOLE_CSP } from '../../apps/api/src/console.js';
import { ILLUSTRATION_LAYERS } from '../../apps/console/src/components/illustration-layers.js';

// The empty-state drawings in Chromium under the console's CSP (REQ-306): each file is drawn
// through `<use>` from its own URL, and both layers take the colour the console passes in.
const DIR = fileURLToPath(new URL('../../apps/console/src/illustrations/', import.meta.url));
const FILES = ['developer', 'simple'].flatMap((set) =>
  ['workflows', 'runs', 'approvals'].map((subject) => `${set}/${subject}.svg`),
);

// The console's built stylesheet (ci:local builds before this runs), so the token classes the
// component uses resolve exactly as they do in the console.
const ASSETS = fileURLToPath(new URL('../../apps/console/dist/assets/', import.meta.url));
const stylesheet = (): string => {
  const name = readdirSync(ASSETS).find((f) => /^index-[\w-]+\.css$/.test(f));
  if (name === undefined) throw new Error('build the console first: no index CSS in dist/assets');
  return readFileSync(`${ASSETS}${name}`, 'utf8');
};

// border-strong and accent per theme, written out (as in the REQ-309 test) so a token or class
// mix-up can't agree with itself.
const LAYER_COLOURS = {
  light: { ink: 'rgb(109, 111, 114)', accent: 'rgb(122, 78, 207)' },
  moreLight: { ink: 'rgb(62, 64, 67)', accent: 'rgb(99, 55, 175)' },
  dark: { ink: 'rgb(109, 111, 114)', accent: 'rgb(185, 161, 254)' },
  moreDark: { ink: 'rgb(210, 212, 215)', accent: 'rgb(215, 204, 254)' },
} as const;

let server: Server | undefined;
let browser: Browser | undefined;
let origin = '';

// Only the colours change between shots, so different bytes mean different pixels.
function page(file: string | null, ink: string, accent: string): string {
  const layers =
    file === null
      ? ''
      : `<use href="/i/${file}#ink" color="${ink}"/><use href="/i/${file}#accent" color="${accent}"/>`;
  return `<!doctype html><html lang="en"><title>t</title><body><svg id="art" viewBox="0 0 160 96" width="320" height="192">${layers}</svg></body></html>`;
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname.startsWith('/i/')) {
      const name = url.pathname.slice(3);
      if (!FILES.includes(name)) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, {
        'content-type': 'image/svg+xml',
        'content-security-policy': CONSOLE_CSP,
      });
      res.end(readFileSync(`${DIR}${name}`));
      return;
    }
    if (url.pathname === '/console.css') {
      res.writeHead(200, { 'content-type': 'text/css' }).end(stylesheet());
      return;
    }
    if (url.pathname === '/themed') {
      const file = url.searchParams.get('file') ?? '';
      const layers = ILLUSTRATION_LAYERS.map(
        (l) => `<use href="/i/${file}#${l.id}" class="${l.className}" data-layer="${l.id}"/>`,
      ).join('');
      res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': CONSOLE_CSP });
      res.end(
        `<!doctype html><html lang="en"><title>t</title><link rel="stylesheet" href="/console.css"><body><svg viewBox="0 0 160 96" width="160" height="96">${layers}</svg></body></html>`,
      );
      return;
    }
    const file = url.searchParams.get('file');
    res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': CONSOLE_CSP });
    res.end(
      page(
        file,
        url.searchParams.get('ink') ?? '#000000',
        url.searchParams.get('accent') ?? '#000000',
      ),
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

async function shot(p: Page, file: string | null, ink: string, accent: string): Promise<string> {
  const query = new URLSearchParams({ ink, accent, ...(file === null ? {} : { file }) });
  await p.goto(`${origin}/?${query.toString()}`);
  await p.waitForLoadState('networkidle');
  return (await p.locator('#art').screenshot()).toString('base64');
}

describe('illustrations in a browser (REQ-306)', () => {
  it('REQ-306: every drawing renders from its file and takes the ink and accent colours given', async () => {
    if (browser === undefined) throw new Error('not started');
    const p = await browser.newPage();
    const violations: string[] = [];
    p.on('console', (msg) => {
      if (/Content Security Policy/i.test(msg.text())) violations.push(msg.text());
    });
    const blank = await shot(p, null, '#3e4043', '#7a4ecf');
    for (const file of FILES) {
      const base = await shot(p, file, '#3e4043', '#7a4ecf');
      expect(base, `${file} draws`).not.toBe(blank);
      expect(await shot(p, file, '#3e4043', '#00a000'), `${file} accent`).not.toBe(base);
      expect(await shot(p, file, '#a000a0', '#7a4ecf'), `${file} ink`).not.toBe(base);
    }
    expect(violations).toEqual([]);
    await p.close();
  }, 120_000);

  it('REQ-306: with the console stylesheet each layer takes border-strong and the one accent in light, dark and more contrast', async () => {
    if (browser === undefined) throw new Error('not started');
    const p = await browser.newPage();
    const violations: string[] = [];
    p.on('console', (msg) => {
      if (/Content Security Policy/i.test(msg.text())) violations.push(msg.text());
    });
    let checked = 0;
    for (const file of FILES) {
      await p.goto(`${origin}/themed?file=${encodeURIComponent(file)}`);
      await p.waitForLoadState('networkidle');
      for (const theme of ['light', 'dark'] as const) {
        for (const contrast of ['system', 'more'] as const) {
          const got = await p.evaluate(
            ([t, c]) => {
              document.documentElement.dataset.theme = t;
              document.documentElement.dataset.contrast = c;
              const colour = (id: string): string => {
                const el = document.querySelector(`[data-layer="${id}"]`);
                return el === null ? 'missing' : getComputedStyle(el).color;
              };
              return { ink: colour('ink'), accent: colour('accent') };
            },
            [theme, contrast] as const,
          );
          const key = contrast === 'more' ? (theme === 'dark' ? 'moreDark' : 'moreLight') : theme;
          expect(got, `${file} ${theme} ${contrast}`).toEqual(LAYER_COLOURS[key]);
          checked += 1;
        }
      }
    }
    expect(checked).toBe(FILES.length * 4);
    expect(violations).toEqual([]);
    await p.close();
  }, 120_000);
});
