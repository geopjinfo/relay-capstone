import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TriggerResponse } from '@relay/contract';
import { CONSOLE_CSP } from '../../apps/api/src/console.js';
import { createTestDatabase, type TestDatabase } from '../harness/test-db.js';
import {
  startStack,
  STACK_STOP_MS,
  STACK_TOKEN,
  type InProcessStack,
} from '../e2e/support/in-process-stack.js';

// Every console route in Chromium, served by the api with its real CSP (REQ-083), failing on any
// `securitypolicyviolation` the page reports (REQ-203b, D-281). The build-time check (REQ-203a)
// reads the bundle's text; this one catches what only a running page does: a style attribute set
// by a library, an injected script, an eval in a dependency.
const CONSOLE_DIST = fileURLToPath(new URL('../../apps/console/dist/', import.meta.url));
// Nothing here runs a side effect, so the worker never reaches its mock world.
const NO_MOCK_WORLD = 'http://127.0.0.1:9';
const TIMEOUT_MS = 120_000;

declare global {
  interface Window {
    __cspViolations?: string[];
  }
}

let db: TestDatabase | undefined;
let stack: InProcessStack | undefined;
let browser: Browser | undefined;
let runId = '';

function base(): string {
  if (stack === undefined) throw new Error('stack not started');
  return stack.url;
}

/** Opens a page that records every CSP violation, from its first script on. */
async function openPage(): Promise<{ page: Page; errors: string[] }> {
  if (browser === undefined) throw new Error('browser not started');
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error' && /Content Security Policy/i.test(msg.text()))
      errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));
  await page.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      window.__cspViolations?.push(
        `${e.violatedDirective} ${e.blockedURI} ${e.sourceFile}:${String(e.lineNumber)}`,
      );
    });
  });
  return { page, errors };
}

const violations = (page: Page): Promise<string[]> =>
  page.evaluate(() => window.__cspViolations ?? []);

beforeAll(async () => {
  if (!existsSync(`${CONSOLE_DIST}index.html`)) {
    throw new Error(`no console build in ${CONSOLE_DIST}: run pnpm build first`);
  }
  db = await createTestDatabase();
  stack = await startStack({
    databaseUrl: db.url,
    mockWorldUrl: NO_MOCK_WORLD,
    consoleDir: CONSOLE_DIST,
  });
  // A large expense parks at finance_gate, so the run, run-detail and approvals pages have rows.
  const res = await fetch(`${base()}/hooks/wf_expense_approval`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-relay-secret': 'whsec_expense_774' },
    body: JSON.stringify({
      employee_email: 'csp@example.com',
      amount_usd: 250,
      description: 'Conference ticket',
    }),
  });
  expect(res.status).toBe(202);
  runId = TriggerResponse.parse(await res.json()).run_id;
  const deadline = Date.now() + 30_000;
  for (;;) {
    const approvals = await fetch(`${base()}/approvals?status=pending`, {
      headers: { authorization: `Bearer ${STACK_TOKEN}` },
    });
    if ((await approvals.text()).includes(runId)) break;
    if (Date.now() > deadline) throw new Error('the run never reached its approval');
    await new Promise((r) => setTimeout(r, 100));
  }
  browser = await chromium.launch();
}, TIMEOUT_MS);

afterAll(async () => {
  await browser?.close();
  await stack?.stop();
  await db?.drop();
}, STACK_STOP_MS + 5_000);

describe('console under its CSP in a real browser', () => {
  it('REQ-203b: serves the console with the api CSP header', async () => {
    const res = await fetch(`${base()}/console/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toBe(CONSOLE_CSP);
  });

  it(
    'REQ-203b: the token page and every route render with no CSP violation',
    async () => {
      const { page, errors } = await openPage();
      await page.goto(`${base()}/console/`);
      await page.getByLabel('API token').fill(STACK_TOKEN);
      await page.getByRole('button', { name: 'Continue' }).click();
      const routes: [string, string][] = [
        ['#/workflows', 'wf_expense_approval'],
        ['#/workflows/wf_expense_approval', 'finance_gate'],
        ['#/runs', runId],
        ['#/runs?workflowId=wf_expense_approval', runId],
        [`#/runs/${runId}`, 'finance_gate'],
        ['#/approvals', runId],
        ['#/no-such-page', 'not found'],
      ];
      for (const [hash, text] of routes) {
        await page.goto(`${base()}/console/${hash}`);
        await page.getByText(text, { exact: false }).first().waitFor({ timeout: 15_000 });
        await page.waitForLoadState('networkidle');
        expect(await violations(page), hash).toEqual([]);
      }
      expect(errors).toEqual([]);
      await page.close();
    },
    TIMEOUT_MS,
  );

  it(
    'REQ-241: at 375 px no page scrolls sideways; wide tables scroll inside their own regions',
    async () => {
      if (browser === undefined) throw new Error('browser not started');
      const page = await browser.newPage({ viewport: { width: 375, height: 800 } });
      await page.goto(`${base()}/console/`);
      await page.getByLabel('API token').fill(STACK_TOKEN);
      await page.getByRole('button', { name: 'Continue' }).click();
      const routes: [string, string][] = [
        ['#/workflows', 'wf_expense_approval'],
        ['#/workflows/wf_expense_approval', 'finance_gate'],
        ['#/runs', runId],
        [`#/runs/${runId}`, 'finance_gate'],
        ['#/approvals', runId],
      ];
      for (const [hash, text] of routes) {
        await page.goto(`${base()}/console/${hash}`);
        await page.getByText(text, { exact: false }).first().waitFor({ timeout: 15_000 });
        const width = await page.evaluate(() => document.documentElement.scrollWidth);
        expect(width, hash).toBeLessThanOrEqual(375);
      }
      // Main never scrolls sideways itself (D-940): a table wider than the phone scrolls in a
      // named, focusable region of its own.
      await page.goto(`${base()}/console/#/runs/${runId}`);
      await page.getByText('finance_gate', { exact: false }).first().waitFor({ timeout: 15_000 });
      const layout = await page.evaluate(() => {
        const el = document.querySelector('main');
        const unscrolled = [...document.querySelectorAll('main table')].filter((table) => {
          const region = table.closest<HTMLElement>('.table-scroll');
          const fits = table.getBoundingClientRect().right <= document.documentElement.clientWidth;
          return !fits && (region?.tabIndex !== 0 || !region.getAttribute('aria-label'));
        });
        return el === null
          ? null
          : { wider: el.scrollWidth > el.clientWidth, unscrolled: unscrolled.length };
      });
      expect(layout).toEqual({ wider: false, unscrolled: 0 });
      await page.close();
    },
    TIMEOUT_MS,
  );

  it(
    'REQ-241: in the dark theme every route renders with no CSP violation, and the skip link shows on focus',
    async () => {
      if (browser === undefined) throw new Error('browser not started');
      const page = await browser.newPage({ colorScheme: 'dark' });
      const seen: string[] = [];
      await page.addInitScript(() => {
        window.__cspViolations = [];
        document.addEventListener('securitypolicyviolation', (e) => {
          window.__cspViolations?.push(`${e.violatedDirective} ${e.blockedURI}`);
        });
      });
      page.on('pageerror', (err) => seen.push(err.message));
      await page.goto(`${base()}/console/`);
      await page.getByLabel('API token').fill(STACK_TOKEN);
      await page.getByRole('button', { name: 'Continue' }).click();
      for (const [hash, text] of [
        ['#/workflows', 'wf_expense_approval'],
        [`#/runs/${runId}`, 'finance_gate'],
        ['#/approvals', runId],
      ] as const) {
        await page.goto(`${base()}/console/${hash}`);
        await page.getByText(text, { exact: false }).first().waitFor({ timeout: 15_000 });
        expect(await violations(page), hash).toEqual([]);
      }
      expect(await page.evaluate(() => getComputedStyle(document.body).colorScheme)).toBe('dark');
      await page.keyboard.press('Tab');
      const skip = page.getByRole('link', { name: 'Skip to main content' });
      await expect.poll(() => skip.evaluate((el) => el === document.activeElement)).toBe(true);
      await expect.poll(async () => (await skip.boundingBox())?.y ?? -1).toBeGreaterThanOrEqual(0);
      expect(seen).toEqual([]);
      await page.close();
    },
    TIMEOUT_MS,
  );

  it('REQ-203b: an inline script is reported, so the check above can fail', async () => {
    const { page } = await openPage();
    await page.goto(`${base()}/console/`);
    await page.evaluate(() => {
      const s = document.createElement('script');
      s.textContent = 'window.__ran = true';
      document.head.append(s);
    });
    await expect
      .poll(() => violations(page))
      .toEqual([expect.stringMatching(/^script-src-elem inline /)]);
    expect(await page.evaluate(() => Object.hasOwn(window, '__ran'))).toBe(false);
    await page.close();
  });
});
