import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SESSION_COOKIE, TriggerResponse } from '@relay/contract';
import { startApi, type ApiHarness } from '../../apps/api/test/support/api-harness.js';
import { memberSession } from './support/console-session.js';

// The G7a exit check in a real browser (D-1554): in the Simple view no page shows an uppercase
// mono label, a raw id or the dotted grid. The unit tests read the stylesheet; this reads what
// Chromium actually computes on the rendered pages.
const CONSOLE_DIR = fileURLToPath(new URL('../../apps/console/dist/', import.meta.url));
const themes = ['light', 'dark'] as const;

let harness: ApiHarness | undefined;
let origin = '';
let browser: Browser | undefined;
let token = '';
let runId = '';

beforeAll(async () => {
  harness = await startApi({
    consoleDir: CONSOLE_DIR,
    env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' },
  });
  await harness.seed();
  const bound = await harness.app.listen({ host: '127.0.0.1', port: 0 });
  origin = `http://localhost:${new URL(bound).port}`;
  token = await memberSession(harness, 'simple-view@example.com', 'editor');
  // No worker runs here, so the run stays queued: enough for its page to show its id somewhere.
  const res = await harness.app.inject({
    method: 'POST',
    url: '/hooks/wf_expense_approval',
    headers: { 'content-type': 'application/json', 'x-relay-secret': 'whsec_expense_774' },
    payload: { employee_email: 'simple@example.com', amount_usd: 250, description: 'Ticket' },
  });
  expect(res.statusCode, res.body).toBe(202);
  runId = TriggerResponse.parse(res.json()).run_id;
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  try {
    await browser?.close();
  } finally {
    await harness?.close();
  }
});

async function open(hash: string, theme: (typeof themes)[number]): Promise<Page> {
  if (browser === undefined) throw new Error('browser not started');
  const page = await browser.newPage({
    viewport: { width: 1280, height: 1024 },
    colorScheme: theme,
  });
  await page.context().addCookies([
    {
      name: SESSION_COOKIE,
      value: token,
      url: origin.replace('http:', 'https:'),
      secure: true,
      httpOnly: true,
    },
  ]);
  // An editor defaults to the Developer view (REQ-359), so the choice is saved as a person would.
  await page.addInitScript(() => {
    window.localStorage.setItem('relay.appearance.view', 'simple');
  });
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
  await page.goto(`${origin}/console/#${hash}`);
  await page.getByRole('heading', { level: 1 }).first().waitFor();
  // The pages poll and hold an event stream open, so wait for content, not network idle.
  await page.getByText('Loading...', { exact: true }).first().waitFor({ state: 'detached' });
  await page
    .locator('main')
    .getByRole('table')
    .or(page.locator('main dl'))
    .or(page.getByText(/^No /))
    .first()
    .waitFor();
  return page;
}

interface Findings {
  view: string | undefined;
  monoLabels: string[];
  dotGrids: string[];
  ids: string[];
}

/** What the Simple view must not show, as Chromium computes it on the visible page. */
const findings = (page: Page, id: string): Promise<Findings> =>
  page.evaluate((runIdText) => {
    // Screen-reader-only text (a row's accessible name, say) is not what the view shows.
    const visible = (el: Element): boolean =>
      el.checkVisibility({ visibilityProperty: true }) && el.closest('.visually-hidden') === null;
    const describe = (el: Element): string =>
      `${el.tagName.toLowerCase()}.${[...el.classList].join('.')} "${el.textContent.trim().slice(0, 40)}"`;
    const all = [...document.querySelectorAll('body *')].filter(visible);
    const monoLabels = all
      .filter((el) => {
        const s = getComputedStyle(el);
        return (
          el.classList.contains('label-caps') &&
          (/mono/i.test(s.fontFamily) || s.textTransform === 'uppercase')
        );
      })
      .map(describe);
    const dotGrids = all
      .filter((el) => getComputedStyle(el).backgroundImage.includes('radial-gradient'))
      .map(describe);
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const ids: string[] = [];
    for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
      const parent = n.parentElement;
      if (parent !== null && visible(parent) && (n.textContent ?? '').includes(runIdText))
        ids.push(describe(parent));
    }
    return { view: document.documentElement.dataset['view'], monoLabels, dotGrids, ids };
  }, id);

describe.each(themes)('Simple view in Chromium, %s theme', (theme) => {
  it.each([
    ['/runs', 'the runs list'],
    ['/approvals', 'the approvals inbox, empty'],
    ['/workflows', 'the workflows list'],
  ])(
    'REQ-302, REQ-303, REQ-359: %s (%s) shows no mono label, run id or dotted grid',
    async (hash) => {
      const page = await open(hash, theme);
      // Lists shorten ids in the middle (IdCell), so a leak shows the id's head, not all of it.
      const found = await findings(page, runId.slice(0, 8));
      await page.close();
      expect(found).toEqual({ view: 'simple', monoLabels: [], dotGrids: [], ids: [] });
    },
    60_000,
  );

  it('REQ-302, REQ-303, REQ-359: the run page shows no mono label, run id or dotted grid', async () => {
    const page = await open(`/runs/${runId}`, theme);
    const found = await findings(page, runId);
    await page.close();
    expect(found).toEqual({ view: 'simple', monoLabels: [], dotGrids: [], ids: [] });
  }, 60_000);
});

describe('the check can fail', () => {
  it('REQ-302, REQ-303, REQ-359: the Developer view shows the run id, so a leak would be seen', async () => {
    if (browser === undefined) throw new Error('browser not started');
    const page = await open(`/runs/${runId}`, 'light');
    await page.evaluate(() => {
      window.localStorage.setItem('relay.appearance.view', 'developer');
    });
    await page.keyboard.press('Shift+D');
    await page.waitForFunction(() => document.documentElement.dataset['view'] === 'developer');
    // The title shows the id shortened in the middle (D-2361), so look for its head.
    const found = await findings(page, runId.slice(0, 8));
    await page.close();
    expect(found.view).toBe('developer');
    expect(found.ids.length).toBeGreaterThan(0);
  }, 60_000);
});
