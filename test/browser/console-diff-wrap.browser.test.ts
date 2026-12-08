import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

// The console's built stylesheet (ci:local builds before this runs), so the classes resolve as
// they do in the console.
const ASSETS = fileURLToPath(new URL('../../apps/console/dist/assets/', import.meta.url));
const stylesheet = (): string => {
  const name = readdirSync(ASSETS).find((f) => /^index-[\w-]+\.css$/.test(f));
  if (name === undefined) throw new Error('build the console first: no index CSS in dist/assets');
  return readFileSync(`${ASSETS}${name}`, 'utf8');
};

const CONSOLE = fileURLToPath(new URL('../../apps/console/', import.meta.url));

// The real JsonDiff, inside the app shell's `wrap-anywhere` main at an inspector panel's width,
// fed a repair diff whose values are long unbroken strings.
const ENTRY = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { JsonDiff, jsonDiff } from './src/components/json-diff.tsx';
const long = 'x'.repeat(160);
const rows = jsonDiff(
  { category: 'billing_and_refunds', priority: 'urgent', summary: long },
  { category: 'billing', priority: 'high', summary: long + 'y' },
);
createRoot(document.getElementById('root')).render(
  createElement('main', { className: 'wrap-anywhere', style: { width: '360px' } },
    createElement(JsonDiff, { rows, caption: 'Repair: call 1 against call 2', beforeLabel: 'Call 1', afterLabel: 'Call 2' })),
);
`;

it('REQ-370: the repair diff keeps each field name whole when the values are long', async () => {
  const bundle = await build({
    stdin: { contents: ENTRY, resolveDir: CONSOLE, loader: 'ts' },
    bundle: true,
    write: false,
    format: 'iife',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'silent',
  });
  const script = bundle.outputFiles[0]?.text ?? '';
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 420, height: 800 } });
    await page.setContent(`<style>${stylesheet()}</style><div id="root"></div>`);
    await page.addScriptTag({ content: script });
    await page.getByRole('table').waitFor();
    // A name that wraps gives its text more than one line box.
    const lines = await page.evaluate(() =>
      [...document.querySelectorAll('th')].map((th) => {
        const range = document.createRange();
        range.selectNodeContents(th.firstChild ?? th);
        return [th.firstChild?.textContent ?? '', range.getClientRects().length] as const;
      }),
    );
    expect(lines.map(([name]) => name)).toEqual([
      'Field',
      'Call 1',
      'Call 2',
      'category',
      'priority',
      'summary',
    ]);
    expect(lines.filter(([, count]) => count !== 1)).toEqual([]);
    // The long values still wrap inside the panel rather than push the table past it.
    const width = await page.getByRole('table').evaluate((t) => t.getBoundingClientRect().width);
    expect(width).toBeLessThanOrEqual(360);
  } finally {
    await browser.close();
  }
});

// The same diff with prose values, as a model's summary field holds: a word may move to the next
// line but is never cut, while a token too long for the column still wraps inside it.
const PROSE_ENTRY = `
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { JsonDiff, jsonDiff } from './src/components/json-diff.tsx';
const rows = jsonDiff(
  { summary: 'Speaker stopped working after two days; customer wants a refund.', token: 'x'.repeat(160) },
  { summary: 'The bluetooth speaker stopped working after two days and the customer wants a refund.', token: 'y'.repeat(160) },
);
createRoot(document.getElementById('root')).render(
  createElement('main', { className: 'wrap-anywhere', style: { width: '360px' } },
    createElement(JsonDiff, { rows, caption: 'Repair: call 1 against call 2', beforeLabel: 'Call 1', afterLabel: 'Call 2' })),
);
`;

it('REQ-370: the repair diff wraps prose values between words, never inside one', async () => {
  const bundle = await build({
    stdin: { contents: PROSE_ENTRY, resolveDir: CONSOLE, loader: 'ts' },
    bundle: true,
    write: false,
    format: 'iife',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'silent',
  });
  const script = bundle.outputFiles[0]?.text ?? '';
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 420, height: 800 } });
    await page.setContent(`<style>${stylesheet()}</style><div id="root"></div>`);
    await page.addScriptTag({ content: script });
    await page.getByRole('table').waitFor();
    // Each word of a prose cell gets one line box; a word cut across lines gets two.
    const cut = await page.evaluate(() => {
      const found: string[] = [];
      for (const td of document.querySelectorAll('td')) {
        const text = td.firstChild;
        if (!(text instanceof Text) || !text.data.includes(' ')) continue;
        let at = 0;
        for (const word of text.data.split(' ')) {
          const range = document.createRange();
          range.setStart(text, at);
          range.setEnd(text, at + word.length);
          if (range.getClientRects().length > 1) found.push(word);
          at += word.length + 1;
        }
      }
      return found;
    });
    expect(cut).toEqual([]);
    const lines = await page.evaluate(() =>
      [...document.querySelectorAll('td')].map((td) => {
        const range = document.createRange();
        range.selectNodeContents(td);
        return range.getClientRects().length;
      }),
    );
    // The prose does wrap (so the check above means something), and so do the long tokens.
    expect(lines.every((count) => count > 1)).toBe(true);
    const width = await page.getByRole('table').evaluate((t) => t.getBoundingClientRect().width);
    expect(width).toBeLessThanOrEqual(360);
  } finally {
    await browser.close();
  }
});
