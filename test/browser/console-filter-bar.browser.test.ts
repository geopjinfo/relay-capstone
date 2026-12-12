import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { SESSION_COOKIE } from '@relay/contract';
import { startApi, type ApiHarness } from '../../apps/api/test/support/api-harness.js';
import { memberSession } from './support/console-session.js';

// The Runs filter bar as Chromium lays it out (#662): jsdom has no layout, so the alignment
// and the Sort select's width can only be checked in a real browser.
const CONSOLE_DIR = fileURLToPath(new URL('../../apps/console/dist/', import.meta.url));

let harness: ApiHarness | undefined;
let origin = '';
let browser: Browser | undefined;
let token = '';

beforeAll(async () => {
  harness = await startApi({
    consoleDir: CONSOLE_DIR,
    env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' },
  });
  await harness.seed();
  const bound = await harness.app.listen({ host: '127.0.0.1', port: 0 });
  origin = `http://localhost:${new URL(bound).port}`;
  token = await memberSession(harness, 'filter-bar@example.com', 'editor');
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  try {
    await browser?.close();
  } finally {
    await harness?.close();
  }
});

async function openRuns(width: number): Promise<Page> {
  if (browser === undefined) throw new Error('browser not started');
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  await page.context().addCookies([
    {
      name: SESSION_COOKIE,
      value: token,
      url: origin.replace('http:', 'https:'),
      secure: true,
      httpOnly: true,
    },
  ]);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`${origin}/console/#/runs`);
  await page.getByRole('search', { name: 'Find runs' }).waitFor();
  await page.getByRole('combobox', { name: 'Sort' }).waitFor();
  return page;
}

interface Field {
  caption: string;
  captionTop: number;
  controlBottom: number;
}

/** Each filter label's caption top and its control's bottom edge, in page pixels. */
const fields = (page: Page): Promise<Field[]> =>
  page.getByRole('search', { name: 'Find runs' }).evaluate((form) =>
    [...form.querySelectorAll('label')].map((label) => {
      const caption = label.firstChild;
      const control = label.querySelector('input, select');
      if (caption === null || control === null) throw new Error('a filter label lost its parts');
      const range = document.createRange();
      range.selectNodeContents(caption);
      return {
        caption: (caption.textContent ?? '').trim(),
        captionTop: range.getBoundingClientRect().top,
        controlBottom: control.getBoundingClientRect().bottom,
      };
    }),
  );

interface SelectFit {
  width: number;
  text: number;
  chrome: number;
}

/** The select's width, its chosen option's text width, and its padding and borders. */
const fit = (page: Page, name: string): Promise<SelectFit> =>
  page.getByRole('combobox', { name }).evaluate((el) => {
    if (!(el instanceof HTMLSelectElement)) throw new Error(`${el.tagName} is not a select`);
    const s = getComputedStyle(el);
    const ctx = document.createElement('canvas').getContext('2d');
    if (ctx === null) throw new Error('no 2d canvas to measure text with');
    ctx.font = `${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
    const chosen = el.selectedOptions[0]?.textContent ?? '';
    return {
      width: el.getBoundingClientRect().width,
      text: ctx.measureText(chosen).width,
      chrome:
        parseFloat(s.paddingLeft) +
        parseFloat(s.paddingRight) +
        parseFloat(s.borderLeftWidth) +
        parseFloat(s.borderRightWidth),
    };
  });

// Room for Chromium's drop-down arrow beside the text; anything wider is the gap #662 saw.
const ARROW_ROOM = 28;

for (const width of [1280, 1920]) {
  it(`REQ-246: at ${String(width)} px the Runs filter captions share one line and the controls one bottom edge`, async () => {
    const page = await openRuns(width);
    try {
      const found = await fields(page);
      expect(found.map((f) => f.caption)).toEqual(['Run ID starts with', 'Created', 'Sort']);
      const [first] = found;
      if (first === undefined) throw new Error('no filter fields');
      for (const f of found) {
        expect(Math.abs(f.captionTop - first.captionTop), `${f.caption} caption`).toBeLessThan(0.5);
        expect(
          Math.abs(f.controlBottom - first.controlBottom),
          `${f.caption} control`,
        ).toBeLessThan(0.5);
      }
    } finally {
      await page.close();
    }
  });
}

it('REQ-246: the Sort and Created selects fit their chosen option, so the arrow sits by the text, and grow for a longer one', async () => {
  const page = await openRuns(1280);
  try {
    for (const name of ['Sort', 'Created']) {
      const f = await fit(page, name);
      expect(f.width, `${name} width`).toBeLessThanOrEqual(f.text + f.chrome + ARROW_ROOM);
    }
    await page.getByRole('combobox', { name: 'Sort' }).selectOption('longest');
    await expect.poll(() => page.url()).toContain('sort=longest');
    const longest = await fit(page, 'Sort');
    // The longer label still shows whole rather than clipped under the arrow.
    expect(longest.width).toBeGreaterThanOrEqual(longest.text + longest.chrome);
    expect(longest.width).toBeLessThanOrEqual(longest.text + longest.chrome + ARROW_ROOM);
  } finally {
    await page.close();
  }
});
