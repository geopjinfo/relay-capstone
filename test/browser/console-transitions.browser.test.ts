import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RunList, TriggerResponse } from '@relay/contract';
import { createTestDatabase, type TestDatabase } from '../harness/test-db.js';
import {
  startStack,
  STACK_STOP_MS,
  STACK_TOKEN,
  type InProcessStack,
} from '../e2e/support/in-process-stack.js';

// Route and shared-element transitions in Chromium (REQ-351): a click to another page runs a
// view transition that carries the run's id from its row to the run page, a poll or a filter
// change never starts one, reduced motion drops every animation, and the CSP holds throughout.
// The motion preference (REQ-348) is driven through Appearance on the same stack.
const CONSOLE_DIST = fileURLToPath(new URL('../../apps/console/dist/', import.meta.url));
const NO_MOCK_WORLD = 'http://127.0.0.1:9';
const TIMEOUT_MS = 120_000;

interface TransitionLog {
  started: number;
  /** view-transition-name values on the page before and after each update. */
  before: string[][];
  after: string[][];
  /** Every view-transition pseudo-element animation, as "pseudo duration". */
  animations: string[][];
}

declare global {
  interface Window {
    __vt?: TransitionLog;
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

/** A signed-in token tab that logs every view transition the page starts. */
async function openConsole(
  reducedMotion: 'reduce' | 'no-preference',
  motionSetting?: 'reduced' | 'full',
): Promise<Page> {
  if (browser === undefined) throw new Error('browser not started');
  const page = await browser.newPage({ reducedMotion });
  await page.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      window.__cspViolations?.push(`${e.violatedDirective} ${e.blockedURI}`);
    });
    const log: TransitionLog = { started: 0, before: [], after: [], animations: [] };
    window.__vt = log;
    const names = (): string[] =>
      [...document.querySelectorAll('*')]
        .map((el) => getComputedStyle(el).viewTransitionName)
        .filter((n) => n !== 'none' && n !== '');
    const start = document.startViewTransition.bind(document);
    document.startViewTransition = (arg?: Parameters<Document['startViewTransition']>[0]) => {
      log.started += 1;
      log.before.push(names());
      const update = typeof arg === 'function' ? arg : arg?.update;
      const wrapped = async (): Promise<void> => {
        await update?.();
        log.after.push(names());
      };
      const transition = start(typeof arg === 'object' ? { ...arg, update: wrapped } : wrapped);
      void transition.ready.then(
        () => {
          log.animations.push(
            document
              .getAnimations()
              .map((a) => {
                const effect = a.effect;
                const pseudo = effect instanceof KeyframeEffect ? (effect.pseudoElement ?? '') : '';
                return `${pseudo} ${String(effect?.getComputedTiming().duration ?? 0)}`;
              })
              .filter((a) => a.startsWith('::view-transition')),
          );
        },
        () => undefined,
      );
      return transition;
    };
  });
  await page.goto(`${base()}/console/`);
  await page.getByLabel('API token').fill(STACK_TOKEN);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.goto(`${base()}/console/#/runs`);
  await page.getByRole('link', { name: runId }).first().waitFor({ timeout: 15_000 });
  // Stands in for the Appearance setting (REQ-348), which the motion preference tests drive.
  if (motionSetting !== undefined)
    await page.evaluate((value) => {
      document.documentElement.dataset.motion = value;
    }, motionSetting);
  return page;
}

const log = async (page: Page): Promise<TransitionLog> =>
  page.evaluate(() => window.__vt ?? { started: 0, before: [], after: [], animations: [] });

/** Clicks the run's row link and waits for the run page. */
async function openRun(page: Page): Promise<void> {
  await page.evaluate(() => {
    if (window.__vt)
      Object.assign(window.__vt, { started: 0, before: [], after: [], animations: [] });
  });
  await page.getByRole('link', { name: runId }).first().click();
  await page.getByText('finance_gate', { exact: false }).first().waitFor({ timeout: 15_000 });
  await page.waitForFunction(
    () => (window.__vt?.animations.length ?? 0) > 0 || (window.__vt?.started ?? 0) > 0,
  );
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
  // A large expense parks at finance_gate, so the run stays live and its page keeps polling.
  const res = await fetch(`${base()}/hooks/wf_expense_approval`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-relay-secret': 'whsec_expense_774' },
    body: JSON.stringify({
      employee_email: 'motion@example.com',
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

describe('route and shared-element transitions (REQ-351)', () => {
  it(
    'REQ-351: opening a run from its row runs one view transition that carries the run id across',
    async () => {
      const page = await openConsole('no-preference');
      await openRun(page);
      const vt = await log(page);
      expect(vt.started).toBe(1);
      const shared = 'run-id';
      // The clicked row's link before, the run heading after, each alone with the name.
      expect(vt.before[0]?.filter((n) => n === shared)).toEqual([shared]);
      expect(vt.after[0]?.filter((n) => n === shared)).toEqual([shared]);
      expect(vt.before[0]).toContain('page');
      // The id moves as one group and the page fades; nothing runs longer than --dur-base.
      const animations = vt.animations[0] ?? [];
      expect(animations).toContainEqual(`::view-transition-group(${shared}) 160`);
      expect(animations).toContainEqual('::view-transition-new(page) 160');
      expect(animations).toContainEqual('::view-transition-old(page) 120');
      for (const a of animations) expect(Number(a.split(' ').at(-1))).toBeLessThanOrEqual(160);
      // The shell is not part of the page transition: only the page and the id are named.
      expect(animations.filter((a) => a.includes('(root)'))).toEqual([]);
      expect(await page.evaluate(() => window.__cspViolations ?? [])).toEqual([]);
      await page.close();
    },
    TIMEOUT_MS,
  );

  it(
    'REQ-351: polling the live run never starts a view transition',
    async () => {
      const page = await openConsole('no-preference');
      await openRun(page);
      const started = (await log(page)).started;
      // The run is waiting on its approval, so the page polls every 2 s: watch three polls.
      let polls = 0;
      page.on('response', (res) => {
        if (res.url().endsWith(`/runs/${runId}`)) polls += 1;
      });
      await page.waitForTimeout(6_500);
      expect(polls).toBeGreaterThanOrEqual(2);
      expect((await log(page)).started).toBe(started);
      await page.close();
    },
    TIMEOUT_MS,
  );

  it(
    'REQ-351: under reduced motion the transition skips: no view-transition animation runs',
    async () => {
      const page = await openConsole('reduce');
      await openRun(page);
      await page.waitForTimeout(300);
      const vt = await log(page);
      expect(vt.animations.flat()).toEqual([]);
      await page.close();
    },
    TIMEOUT_MS,
  );

  it(
    'REQ-351: changing the runs filter stays on the page and starts no view transition',
    async () => {
      const page = await openConsole('no-preference');
      await page.evaluate(() => {
        if (window.__vt) window.__vt.started = 0;
      });
      await page.goto(`${base()}/console/#/runs?workflowId=wf_expense_approval`);
      await page.getByRole('link', { name: runId }).first().waitFor({ timeout: 15_000 });
      await page.waitForTimeout(300);
      expect((await log(page)).started).toBe(0);
      await page.close();
    },
    TIMEOUT_MS,
  );

  it(
    'REQ-351: the in-app setting wins: "reduced" drops the animations, "full" keeps them',
    async () => {
      const reduced = await openConsole('no-preference', 'reduced');
      await openRun(reduced);
      await reduced.waitForTimeout(300);
      expect((await log(reduced)).animations.flat()).toEqual([]);
      await reduced.close();

      const full = await openConsole('reduce', 'full');
      await openRun(full);
      await full.waitForFunction(() => (window.__vt?.animations.length ?? 0) > 0);
      expect((await log(full)).animations.flat()).toContainEqual('::view-transition-new(page) 160');
      await full.close();
    },
    TIMEOUT_MS,
  );
});

declare global {
  interface Window {
    __motionAtLoad?: string;
  }
}

/** Names of the animations running on the page right now, CSS and Web Animations alike. */
const runningAnimations = async (page: Page): Promise<string[]> =>
  page.evaluate(() =>
    document
      .getAnimations()
      .filter((a) => a.playState === 'running')
      .map((a) => (a instanceof CSSAnimation ? a.animationName : a.constructor.name)),
  );

/**
 * A token tab on the runs list, with every listed run shown as running so the chip's turning
 * icon (an infinite CSS animation) is on screen. It records `data-motion` at DOMContentLoaded:
 * the entry module has run by then, and React's first render, which is scheduled, has not.
 */
async function openRunningList(reducedMotion: 'reduce' | 'no-preference'): Promise<Page> {
  if (browser === undefined) throw new Error('browser not started');
  const page = await browser.newPage({ reducedMotion });
  await page.addInitScript(() => {
    document.addEventListener('DOMContentLoaded', () => {
      window.__motionAtLoad = document.documentElement.dataset.motion ?? 'unset';
    });
  });
  await page.route(
    (url) => url.pathname === '/runs',
    async (route) => {
      const response = await route.fetch();
      const body = RunList.parse(await response.json());
      await route.fulfill({
        response,
        json: { ...body, runs: body.runs.map((run) => ({ ...run, status: 'running' })) },
      });
    },
  );
  await page.goto(`${base()}/console/`);
  await page.getByLabel('API token').fill(STACK_TOKEN);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.goto(`${base()}/console/#/runs`);
  await page.locator('[data-status="running"]').first().waitFor({ timeout: 15_000 });
  return page;
}

/**
 * Saves a motion choice the way Appearance does (its component test drives the select; the page
 * needs a signed-in session this token stack doesn't have), then reloads the runs list.
 */
async function saveMotionAndReload(page: Page, value: 'reduced' | 'full'): Promise<void> {
  await page.evaluate((v) => {
    window.localStorage.setItem('relay.appearance.motion', v);
  }, value);
  await page.reload();
  await page.locator('[data-status="running"]').first().waitFor({ timeout: 15_000 });
}

describe('motion preference (REQ-348)', () => {
  it(
    'REQ-348: a saved "Reduced" is on <html> once the entry module runs and leaves no animation running',
    async () => {
      const page = await openRunningList('no-preference');
      expect(await runningAnimations(page)).toContain('spin');
      await saveMotionAndReload(page, 'reduced');
      expect(await page.evaluate(() => window.__motionAtLoad)).toBe('reduced');
      await page.waitForTimeout(300);
      expect(await runningAnimations(page)).toEqual([]);
      await page.close();
    },
    TIMEOUT_MS,
  );

  it(
    "REQ-348: System follows the device's reduce setting, and Full keeps motion on under it",
    async () => {
      const page = await openRunningList('reduce');
      expect(await page.evaluate(() => window.__motionAtLoad)).toBe('system');
      await page.waitForTimeout(300);
      expect(await runningAnimations(page)).toEqual([]);
      await saveMotionAndReload(page, 'full');
      expect(await page.evaluate(() => window.__motionAtLoad)).toBe('full');
      expect(await runningAnimations(page)).toContain('spin');
      await page.close();
    },
    TIMEOUT_MS,
  );
});
