import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../harness/test-db.js';
import {
  startStack,
  STACK_STOP_MS,
  STACK_TOKEN,
  type InProcessStack,
} from '../e2e/support/in-process-stack.js';

// Motion performance in Chromium (REQ-356): the runs list at 500 rows scrolls and hovers with
// no animation frame over 50 ms, and a hidden tab pauses running animations.
const CONSOLE_DIST = fileURLToPath(new URL('../../apps/console/dist/', import.meta.url));
const NO_MOCK_WORLD = 'http://127.0.0.1:9';
const TIMEOUT_MS = 240_000;
const ROWS = 500;

declare global {
  interface Window {
    __frames?: number[];
  }
}

let db: TestDatabase | undefined;
let stack: InProcessStack | undefined;
let browser: Browser | undefined;

function base(): string {
  if (stack === undefined) throw new Error('stack not started');
  return stack.url;
}

async function openRuns(): Promise<Page> {
  if (browser === undefined) throw new Error('browser not started');
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  // Start on the runs route so pagination does not race a route view transition.
  await page.goto(`${base()}/console/#/runs`);
  await page.getByLabel('API token').fill(STACK_TOKEN);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.locator('tbody tr').first().waitFor({ timeout: 15_000 });
  return page;
}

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
  // Seed the runs in their parked state so the first-page poll sees stable rows throughout.
  // Through the webhook a worker was still moving runs to waiting_approval while the list polled,
  // so rows kept re-rendering under the Load more button. These runs have no jobs to claim.
  const seeded = await db.pool.query(
    `INSERT INTO runs (id, workspace_id, workflow_id, workflow_version, definition_snapshot,
                       status, trigger_type, created_at, started_at)
     SELECT 'run_' || gen_random_uuid(), w.workspace_id, w.id, w.published_version, w.definition,
            'waiting_approval', 'webhook', now() - n * interval '1 second',
            now() - n * interval '1 second'
       FROM workflows w CROSS JOIN generate_series(1, $1::integer) AS series(n)
      WHERE w.id = 'wf_expense_approval'`,
    [ROWS],
  );
  expect(seeded.rowCount).toBe(ROWS);
  browser = await chromium.launch();
}, TIMEOUT_MS);

afterAll(async () => {
  await browser?.close();
  await stack?.stop();
  await db?.drop();
}, STACK_STOP_MS + 5_000);

describe('motion performance (REQ-356)', () => {
  it(
    'REQ-356: at 500 rows the runs list scrolls and hovers with no frame spending over 50 ms on style, layout and paint',
    async () => {
      const page = await openRuns();
      const more = page.getByRole('button', { name: 'Load more' });
      const rows = page.locator('tbody tr');
      while ((await rows.count()) < ROWS) {
        const before = await rows.count();
        await more.click({ timeout: 15_000 });
        await expect.poll(() => rows.count(), { timeout: 15_000 }).toBeGreaterThan(before);
      }
      expect(await page.locator('tbody tr').count()).toBeGreaterThanOrEqual(ROWS);
      // Rendering 500 rows is React's work, not motion's: measure from here on.
      await page.waitForTimeout(500);
      // Without long-animation-frame support the check below would pass on nothing.
      expect(
        await page.evaluate(() =>
          PerformanceObserver.supportedEntryTypes.includes('long-animation-frame'),
        ),
      ).toBe(true);
      await page.evaluate(() => {
        window.__frames = [];
        // Motion costs style, layout and paint, the part of a frame from styleAndLayoutStart (or
        // renderStart) to its end. Script time, such as React re-rendering the rows when the
        // list polls, is the list's cost, not motion's, and isn't counted.
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            const at = (key: string): number => {
              const value: unknown = key in entry ? Reflect.get(entry, key) : 0;
              return typeof value === 'number' ? value : 0;
            };
            const from = at('styleAndLayoutStart') || at('renderStart') || entry.startTime;
            window.__frames?.push(entry.startTime + entry.duration - from);
          }
        }).observe({ type: 'long-animation-frame' });
      });
      const links = page.locator('tbody tr a');
      const count = await links.count();
      for (let i = 0; i < count; i += 10) {
        await links.nth(i).hover();
        await page.mouse.wheel(0, 240);
      }
      await page.waitForTimeout(500);
      const frames = await page.evaluate(() => window.__frames ?? []);
      expect(Math.max(0, ...frames)).toBeLessThanOrEqual(50);
      await page.close();
    },
    TIMEOUT_MS,
  );

  it(
    'REQ-356: a hidden tab pauses CSS and scripted animations, holds new ones, and resumes on show',
    async () => {
      const page = await openRuns();
      const states = await page.evaluate(async () => {
        const frame = (): Promise<unknown> => new Promise((r) => requestAnimationFrame(r));
        // A real CSS animation from the console's own stylesheet: the skeleton pulse.
        const pulse = document.createElement('span');
        pulse.className = 'animate-pulse motion-cut:animate-none';
        document.body.append(pulse);
        const scripted = document.body.animate([{ opacity: 1 }, { opacity: 0.99 }], {
          duration: 1000,
          iterations: 3,
        });
        let hidden = false;
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          get: () => (hidden ? 'hidden' : 'visible'),
        });
        const flip = (value: boolean): void => {
          hidden = value;
          document.dispatchEvent(new Event('visibilitychange'));
        };
        await frame();
        const css = (el: Element): string => el.getAnimations()[0]?.playState ?? 'none';
        const before = [css(pulse), scripted.playState];
        flip(true);
        // A CSS animation that starts while hidden is held too.
        const late = document.createElement('span');
        late.className = 'animate-pulse motion-cut:animate-none';
        document.body.append(late);
        await frame();
        const whileHidden = [css(pulse), scripted.playState, css(late)];
        flip(false);
        await frame();
        const after = [css(pulse), scripted.playState, css(late)];
        scripted.cancel();
        pulse.remove();
        late.remove();
        return { before, whileHidden, after };
      });
      expect(states).toEqual({
        before: ['running', 'running'],
        whileHidden: ['paused', 'paused', 'paused'],
        after: ['running', 'running', 'running'],
      });
      await page.close();
    },
    TIMEOUT_MS,
  );
});
