import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SESSION_COOKIE, TemplateDetail, Workflow } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../apps/api/test/support/api-harness.js';
import { adminSession } from './support/console-session.js';

// The builder in a real browser (REQ-332): keyboard-only flows from blank and from a template,
// axe in both themes, the console CSP with motion on, and a 200-step workflow. The flow from plain
// English waits for the describe flow (REQ-328), D-1160 and D-1632.
const CONSOLE_DIR = fileURLToPath(new URL('../../apps/console/dist/', import.meta.url));
const consoleRequire = createRequire(new URL('../../apps/console/package.json', import.meta.url));
const axeSource = readFileSync(consoleRequire.resolve('axe-core/axe.min.js'), 'utf8');
const wcagTags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa'];
const themes = ['light', 'dark'] as const;
type Theme = (typeof themes)[number];
const desktop = { width: 1280, height: 1024 };
const LIMITS = { max_steps: 10, timeout_seconds: 60, max_ai_tokens: 0 };
const LARGE = 200;

let harness: ApiHarness | undefined;
let browser: Browser | undefined;
let origin = '';
let session = '';

declare global {
  interface Window {
    __pointers?: number;
    __cspViolations?: string[];
  }
}

function h(): ApiHarness {
  if (harness === undefined) throw new Error('api not started');
  return harness;
}

async function create(definition: Record<string, unknown>): Promise<void> {
  const res = await h().app.inject({
    method: 'POST',
    url: '/workflows',
    headers: AUTH,
    payload: definition,
  });
  expect(res.statusCode, res.body).toBe(201);
}

async function read(id: string): Promise<Workflow> {
  const res = await h().app.inject({ method: 'GET', url: `/workflows/${id}`, headers: AUTH });
  expect(res.statusCode, res.body).toBe(200);
  return Workflow.parse(res.json());
}

const notify = (id: string, next: string | null): Record<string, unknown> => ({
  id,
  type: 'notify',
  params: { channel: 'chat', to: '#ops', message: `Step ${id}` },
  next,
});

beforeAll(async () => {
  harness = await startApi({
    consoleDir: CONSOLE_DIR,
    env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true', RELAY_TEMPLATES: 'true' },
  });
  // "From blank": one step, so the flow builds the rest by keyboard.
  await create({
    id: 'wf_builder_blank',
    name: 'Order follow-up',
    trigger: { type: 'manual' },
    entry: 'done',
    limits: LIMITS,
    nodes: [notify('done', null)],
  });
  // A refund nothing approves: publish allows it, with the approval-path warning. The axe copy
  // stays unedited, so its states don't depend on the order the tests run in.
  for (const id of ['wf_builder_refund', 'wf_builder_axe']) {
    await create({
      id,
      name: 'Refund without approval',
      trigger: { type: 'manual' },
      entry: 'refund',
      limits: LIMITS,
      nodes: [
        {
          id: 'refund',
          type: 'order_action',
          params: { action: 'refund', order_id: '{{trigger.body.order_id}}' },
          next: null,
        },
      ],
    });
  }
  const chain = Array.from({ length: LARGE }, (_, i) =>
    notify(`s${String(i + 1)}`, i + 1 < LARGE ? `s${String(i + 2)}` : null),
  );
  await create({
    id: 'wf_builder_large',
    name: 'Two hundred steps',
    trigger: { type: 'manual' },
    entry: 's1',
    limits: { ...LIMITS, max_steps: LARGE },
    nodes: chain,
  });
  session = await adminSession(h(), 'builder@example.com');
  const bound = await h().app.listen({ host: '127.0.0.1', port: 0 });
  origin = `http://localhost:${new URL(bound).port}`;
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  try {
    await browser?.close();
  } finally {
    await harness?.close();
  }
});

interface Opened {
  page: Page;
  /** Page errors and CSP or other console errors seen since the builder opened. */
  problems: string[];
}

type OpenOptions = { theme?: Theme; motion?: 'reduce' | 'no-preference' };

async function openBuilder(id: string, options: OpenOptions = {}): Promise<Opened> {
  const opened = await openConsole(`#/workflows/${id}/builder`, options);
  await opened.page.getByRole('heading', { level: 1, name: /^Builder:/ }).waitFor();
  await opened.page.locator('[data-step-row]').first().waitFor();
  return opened;
}

/** A console page signed in, watching for trusted pointers, CSP violations and errors. */
async function openConsole(hash: string, options: OpenOptions = {}): Promise<Opened> {
  if (browser === undefined) throw new Error('browser not started');
  const page = await browser.newPage({ viewport: desktop });
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push(`console: ${m.text()}`);
  });
  await page.addInitScript(() => {
    window.__pointers = 0;
    window.__cspViolations = [];
    // Trusted pointer input only: a key press that clicks a button fires no pointerdown.
    document.addEventListener(
      'pointerdown',
      (e) => {
        if (e.isTrusted) window.__pointers = (window.__pointers ?? 0) + 1;
      },
      true,
    );
    document.addEventListener('securitypolicyviolation', (e) => {
      window.__cspViolations?.push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  await page.emulateMedia({
    colorScheme: options.theme ?? 'light',
    reducedMotion: options.motion ?? 'no-preference',
  });
  await page.context().addCookies([
    {
      name: SESSION_COOKIE,
      value: session,
      url: origin.replace('http:', 'https:'),
      secure: true,
      httpOnly: true,
    },
  ]);
  await page.goto(`${origin}/console/${hash}`);
  await page.locator('h1').first().waitFor();
  // Motion is on unless asked otherwise: neither the system nor the in-app setting cuts it.
  expect(
    await page.evaluate(
      () =>
        document.documentElement.dataset.motion !== 'reduced' &&
        !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    ),
  ).toBe(options.motion !== 'reduce');
  return { page, problems };
}

/** The focused element as its accessibility snapshot line, such as `button "Publish…"`. */
async function focused(page: Page): Promise<string> {
  const at = page.locator(':focus');
  if ((await at.count()) === 0) return '(nothing focused)';
  const snapshot = await at.ariaSnapshot({ timeout: 2_000 });
  return (snapshot.split('\n')[0] ?? '').replace(/^- /, '').replace(/:$/, '');
}

// Paced like a person: Base UI's focus guards move focus on the next task, not synchronously.
async function press(page: Page, key: string): Promise<void> {
  await page.keyboard.press(key);
  await page.waitForTimeout(40);
}

async function tabTo(page: Page, want: RegExp, limit = 120): Promise<void> {
  const trail: string[] = [];
  for (let i = 0; i < limit; i++) {
    await press(page, 'Tab');
    const now = await focused(page);
    if (want.test(now)) return;
    trail.push(now);
  }
  throw new Error(`Tab never reached ${String(want)}; it went ${trail.join(' | ')}`);
}

async function typeText(page: Page, text: string): Promise<void> {
  await page.keyboard.type(text, { delay: 10 });
}

async function expectClean(opened: Opened): Promise<void> {
  const { page, problems } = opened;
  expect(
    await page.evaluate(() => window.__cspViolations ?? ['the CSP listener never ran']),
  ).toEqual([]);
  expect(problems).toEqual([]);
}

async function expectKeyboardOnly(page: Page): Promise<void> {
  expect(await page.evaluate(() => window.__pointers ?? -1)).toBe(0);
}

describe('builder keyboard flows (REQ-332)', () => {
  it('REQ-332: builds a one-step workflow out and publishes it with the keyboard alone, motion on, under the CSP', async () => {
    const opened = await openBuilder('wf_builder_blank');
    const { page } = opened;
    try {
      await tabTo(page, /^button "Add step after done"/);
      await press(page, 'Enter');
      await page.getByRole('alertdialog', { name: 'Add a step' }).waitFor();
      expect(await focused(page)).toMatch(/^searchbox "Filter steps"/);
      await typeText(page, 'approval');
      await press(page, 'ArrowDown');
      await press(page, 'Enter');
      await page.getByRole('heading', { level: 2, name: 'Step approval' }).waitFor();
      await expect.poll(() => focused(page)).toMatch(/^heading "Step approval"/);

      await tabTo(page, /^textbox "Message to the approver/);
      await typeText(page, 'Refund {{trigger.body.order_id}}?');
      await tabTo(page, /^button "Add a step on Then"/);
      await press(page, 'Enter');
      await page.getByRole('alertdialog', { name: 'Add a step' }).waitFor();
      await typeText(page, 'order');
      // One step matches, so Enter in the filter adds it.
      await press(page, 'Enter');
      await page.getByRole('heading', { level: 2, name: /^Step order_action/ }).waitFor();

      await tabTo(page, /^combobox "Action/);
      await press(page, 'ArrowDown');
      await tabTo(page, /^textbox "Order"/);
      await typeText(page, '{{trigger.body.order_id}}');

      await tabTo(page, /^button "Publish…"/, 200);
      await press(page, 'Enter');
      const dialog = page.getByRole('alertdialog', { name: 'Publish workflow' });
      await dialog.waitFor();
      const publish = dialog.getByRole('button', { name: 'Publish', exact: true });
      await expect.poll(() => publish.isEnabled(), { timeout: 10_000 }).toBe(true);
      await tabTo(page, /^button "Publish"/);
      await press(page, 'Enter');
      await dialog.waitFor({ state: 'hidden' });

      const saved = await read('wf_builder_blank');
      expect(saved.status).toBe('published');
      expect(saved.definition.nodes.map((n) => [n.id, n.type, n.next ?? null])).toEqual([
        ['done', 'notify', 'approval'],
        ['approval', 'approval', 'order_action'],
        ['order_action', 'order_action', null],
      ]);
      expect(saved.definition.nodes[1]?.params).toEqual({
        message: 'Refund {{trigger.body.order_id}}?',
      });
      expect(saved.definition.nodes[2]?.params).toEqual({
        action: 'refund',
        order_id: '{{trigger.body.order_id}}',
      });
      await expectKeyboardOnly(page);
      await expectClean(opened);
    } finally {
      await page.close();
    }
  }, 90_000);

  it('REQ-332: fixes the approval warning with the keyboard alone, as one undo step, and publishes', async () => {
    const opened = await openBuilder('wf_builder_refund');
    const { page } = opened;
    const issues = page.getByRole('region', { name: 'Issues' });
    const rows = page.locator('[data-step-row]');
    // The fix leaves a suggestion (the approval message doesn't show the order), not a warning.
    const warnings = issues.getByRole('region', { name: /^Publish allows these/ });
    try {
      await issues.getByText(/to check/).waitFor();
      await tabTo(page, /^button "Show issues/);
      await press(page, 'Enter');
      await expect.poll(() => warnings.count()).toBe(1);
      await tabTo(page, /^button "Add an approval before refund"/);
      await press(page, 'Enter');
      await expect.poll(() => rows.count()).toBe(2);
      await expect.poll(() => warnings.count()).toBe(0);

      // One undo step takes the whole fix back, and redo puts it back.
      await tabTo(page, /^button "Undo"/);
      await press(page, 'Enter');
      await expect.poll(() => rows.count()).toBe(1);
      await expect.poll(() => warnings.count()).toBe(1);
      await press(page, 'Tab');
      expect(await focused(page)).toMatch(/^button "Redo"/);
      await press(page, 'Enter');
      await expect.poll(() => rows.count()).toBe(2);
      await expect.poll(() => warnings.count()).toBe(0);

      await press(page, 'Tab');
      expect(await focused(page)).toMatch(/^button "Publish…"/);
      await press(page, 'Enter');
      const dialog = page.getByRole('alertdialog', { name: 'Publish workflow' });
      await dialog.waitFor();
      const publish = dialog.getByRole('button', { name: 'Publish', exact: true });
      await expect.poll(() => publish.isEnabled(), { timeout: 10_000 }).toBe(true);
      expect(await dialog.getByRole('region', { name: 'Warnings' }).count()).toBe(0);
      await tabTo(page, /^button "Publish"/);
      await press(page, 'Enter');
      await dialog.waitFor({ state: 'hidden' });

      const saved = await read('wf_builder_refund');
      expect(saved.status).toBe('published');
      const approval = saved.definition.nodes.find((n) => n.type === 'approval');
      expect(approval?.next).toBe('refund');
      expect(saved.definition.entry).toBe(approval?.id);
      expect(approval?.params).toEqual({ message: 'Approve refund before it runs.' });
      await expectKeyboardOnly(page);
      await expectClean(opened);
    } finally {
      await page.close();
    }
  }, 90_000);

  it('REQ-332: Tab stays inside the step picker, the data picker and the publish dialog, and Escape returns focus to the button that opened each', async () => {
    const opened = await openBuilder('wf_builder_axe');
    const { page } = opened;
    const cycle = async (dialog: string, opener: RegExp): Promise<void> => {
      await page.getByRole('alertdialog', { name: dialog }).waitFor();
      for (let i = 0; i < 12; i++) {
        await press(page, 'Tab');
        const inside = await page.evaluate((name) => {
          const title = document.activeElement
            ?.closest('[role="alertdialog"]')
            ?.getAttribute('aria-labelledby');
          return title != null && document.getElementById(title)?.textContent === name;
        }, dialog);
        expect(inside, `Tab ${String(i + 1)} in ${dialog} left it for ${await focused(page)}`).toBe(
          true,
        );
      }
      await press(page, 'Escape');
      await page.getByRole('alertdialog', { name: dialog }).waitFor({ state: 'hidden' });
      await expect.poll(() => focused(page)).toMatch(opener);
    };
    try {
      await tabTo(page, /^button "Add step after refund"/);
      await press(page, 'Enter');
      await cycle('Add a step', /^button "Add step after refund"/);

      await tabTo(page, /^button "App or API refund order_action"/);
      await press(page, 'Enter');
      await tabTo(page, /^button "Insert data into Order/);
      await press(page, 'Enter');
      await cycle('Insert data into Order', /^button "Insert data into Order/);

      await tabTo(page, /^button "Publish…"/, 200);
      await press(page, 'Enter');
      await cycle('Publish workflow', /^button "Publish…"/);
      await expectKeyboardOnly(page);
      await expectClean(opened);
    } finally {
      await page.close();
    }
  }, 90_000);

  it('REQ-332: starts from a template and publishes it with the keyboard alone, motion on, under the CSP', async () => {
    const opened = await openConsole('#/templates');
    const { page } = opened;
    try {
      await page.getByRole('heading', { level: 1, name: 'Templates' }).waitFor();
      await tabTo(page, /^searchbox "Search"/);
      await typeText(page, 'expense');
      await expect.poll(() => page.getByText('1 template', { exact: true }).count()).toBe(1);

      // The preview keeps Tab inside, and Escape gives focus back to its button.
      await tabTo(page, /^button "Preview Expense approval"/);
      await press(page, 'Enter');
      const preview = page.getByRole('dialog', { name: 'Expense approval' });
      await preview.waitFor();
      for (let i = 0; i < 30; i++) {
        await press(page, 'Tab');
        expect(
          await page.evaluate(
            (el) => el.contains(document.activeElement),
            await preview.elementHandle(),
          ),
        ).toBe(true);
      }
      await press(page, 'Escape');
      await preview.waitFor({ state: 'hidden' });
      await expect.poll(() => focused(page)).toMatch(/^button "Preview Expense approval"/);

      await tabTo(page, /^link "Use this template Expense approval"/);
      await press(page, 'Enter');
      await page.getByRole('heading', { level: 1, name: 'Use Expense approval' }).waitFor();
      await tabTo(page, /^textbox "Workflow name"/);
      await typeText(page, 'Team expenses');
      await tabTo(page, /^textbox "Workflow id/);
      await typeText(page, 'wf_builder_template');
      await tabTo(page, /^textbox "Approval threshold"/);
      await page.keyboard.press('ControlOrMeta+A');
      await typeText(page, '250');
      await tabTo(page, /^button "Create draft"/);
      await press(page, 'Enter');
      // The confirmation takes focus, so a screen reader hears the draft was made.
      await page.getByRole('heading', { level: 1, name: 'Draft created' }).waitFor();
      await expect.poll(() => focused(page)).toMatch(/^heading "Draft created"/);

      await tabTo(page, /^link "Open the draft in the builder"/);
      await press(page, 'Enter');
      await page.getByRole('heading', { level: 1, name: /^Builder:/ }).waitFor();
      await page.locator('[data-step-row]').first().waitFor();
      await tabTo(page, /^button "Publish…"/, 200);
      await press(page, 'Enter');
      const dialog = page.getByRole('alertdialog', { name: 'Publish workflow' });
      await dialog.waitFor();
      const publish = dialog.getByRole('button', { name: 'Publish', exact: true });
      await expect.poll(() => publish.isEnabled(), { timeout: 10_000 }).toBe(true);
      await tabTo(page, /^button "Publish"/);
      await press(page, 'Enter');
      await dialog.waitFor({ state: 'hidden' });

      const saved = await read('wf_builder_template');
      expect(saved.status).toBe('published');
      expect(saved.name).toBe('Team expenses');
      const template = await h().app.inject({
        method: 'GET',
        url: '/templates/wf_expense_approval',
        headers: AUTH,
      });
      expect(template.statusCode, template.body).toBe(200);
      const nodes = TemplateDetail.parse(template.json()).definition.nodes;
      // The template as it was, with only the threshold changed.
      expect(saved.definition.nodes).toEqual(
        nodes.map((n) =>
          n.id === 'is_large' ? { ...n, params: { ...n.params, right: '250' } } : n,
        ),
      );
      await expectKeyboardOnly(page);
      await expectClean(opened);
    } finally {
      await page.close();
    }
  }, 90_000);
});

async function axeViolations(page: Page): Promise<string[]> {
  // Evaluating through Playwright keeps the console's real CSP in place.
  await page.evaluate(axeSource);
  return page.evaluate(async (tags) => {
    const { axe } = window;
    if (axe === undefined) throw new Error('axe did not load');
    const result = await axe.run(document, { runOnly: { type: 'tag', values: tags } });
    return result.violations.flatMap(({ id, nodes }) =>
      nodes.map(({ target }) => `${id}: ${target.join(' ')}`),
    );
  }, wcagTags);
}

describe('builder accessibility (REQ-332)', () => {
  it.each(themes)(
    'REQ-332: axe reports zero WCAG 2.2 AA violations across the builder states in %s',
    async (theme) => {
      const opened = await openBuilder('wf_builder_axe', { theme, motion: 'reduce' });
      const { page } = opened;
      const found: Record<string, string[]> = {};
      const check = async (state: string): Promise<void> => {
        await page.evaluate(() => document.fonts.ready);
        found[state] = await axeViolations(page);
      };
      try {
        expect(await page.locator('html').evaluate((el) => getComputedStyle(el).colorScheme)).toBe(
          theme,
        );
        await page
          .getByRole('region', { name: 'Issues' })
          .getByText(/to check/)
          .waitFor();
        await check('opened');

        await tabTo(page, /^button "Show issues/);
        await press(page, 'Enter');
        await tabTo(page, /^button "Show the path"/);
        await press(page, 'Enter');
        await expect.poll(() => focused(page)).toBe('button "Show the path" [pressed]');
        await check('issues with the approval path shown');

        await tabTo(page, /^button "App or API refund order_action"/, 200);
        await press(page, 'Enter');
        await page.getByRole('heading', { level: 2, name: 'Step refund' }).waitFor();
        await check('step selected');

        await tabTo(page, /^button "Add a step on Then"/);
        await press(page, 'Enter');
        await page.getByRole('alertdialog', { name: 'Add a step' }).waitFor();
        await check('step picker');
        await press(page, 'Escape');

        await tabTo(page, /^button "Insert data into Order/, 200);
        await press(page, 'Enter');
        await page.getByRole('alertdialog', { name: /^Insert data/ }).waitFor();
        await check('data picker');
        await press(page, 'Escape');

        await tabTo(page, /^button "Publish…"/, 200);
        await press(page, 'Enter');
        const dialog = page.getByRole('alertdialog', { name: 'Publish workflow' });
        await expect
          .poll(() => dialog.getByRole('button', { name: 'Publish', exact: true }).isEnabled())
          .toBe(true);
        await check('publish dialog');
        await press(page, 'Escape');

        expect(found).toEqual(Object.fromEntries(Object.keys(found).map((k) => [k, []])));
        await expectClean(opened);
      } finally {
        await page.close();
      }
    },
    90_000,
  );

  it.each(themes)(
    'REQ-332: axe reports zero WCAG 2.2 AA violations on the way in from a template in %s',
    async (theme) => {
      const opened = await openConsole('#/templates', { theme, motion: 'reduce' });
      const { page } = opened;
      const found: Record<string, string[]> = {};
      const check = async (state: string): Promise<void> => {
        await page.evaluate(() => document.fonts.ready);
        found[state] = await axeViolations(page);
      };
      try {
        await page.getByRole('heading', { level: 1, name: 'Templates' }).waitFor();
        await page.locator('article').first().waitFor();
        await check('gallery');
        await tabTo(page, /^button "Preview Expense approval"/, 300);
        await press(page, 'Enter');
        await page.getByRole('dialog', { name: 'Expense approval' }).waitFor();
        await check('preview');
        await press(page, 'Escape');
        await tabTo(page, /^link "Use this template Expense approval"/);
        await press(page, 'Enter');
        await page.getByRole('heading', { level: 1, name: 'Use Expense approval' }).waitFor();
        await check('use form');
        // Submitting blank shows every problem at once, the state most likely to break contrast.
        await tabTo(page, /^textbox "Workflow name"/);
        await page.keyboard.press('ControlOrMeta+A');
        await press(page, 'Delete');
        await tabTo(page, /^button "Create draft"/);
        await press(page, 'Enter');
        await page.getByRole('alert').first().waitFor();
        await check('use form with problems');

        expect(found).toEqual(Object.fromEntries(Object.keys(found).map((k) => [k, []])));
        await expectClean(opened);
      } finally {
        await page.close();
      }
    },
    90_000,
  );
});

declare global {
  interface Window {
    __events?: number[];
  }
}

// The INP "good" line. Measured at 30 to 70 ms a key press and 70 to 110 ms a selection since
// REQ-326, from 150 to 300 ms a key press before it (EXPERIMENTS E-022, D-1240).
const OPEN_MS = 3_000;
const SELECT_MS = 200;
const KEY_MS = 200;
// The canvas is one stop, so the Steps list is a few dozen presses in, not 400 (REQ-326).
const TABS_TO_STEPS = 40;

/** The longest input event (keydown to the next paint) the interaction caused, in ms. */
async function slowest(page: Page, act: () => Promise<void>): Promise<number> {
  await page.evaluate(() => {
    window.__events = [];
  });
  await act();
  // Entries arrive after the frame that paints the result; an interaction that records none
  // would read as 0 ms and pass any ceiling, so wait for one.
  await expect
    .poll(() => page.evaluate(() => window.__events?.length ?? 0), {
      message: 'no Event Timing entry of 16 ms or more',
    })
    .toBeGreaterThan(0);
  // A later key in the same act (End, then Enter) can report a frame or two after the first.
  await page.waitForTimeout(300);
  return page.evaluate(() => Math.max(...(window.__events ?? [])));
}

describe('a 200-step workflow in the builder (REQ-332)', () => {
  it('REQ-332, REQ-326: opens with every step on the list and the canvas, the Steps list is a short Tab path away, and selecting and typing stay under 200 ms', async () => {
    const opened = await openBuilder('wf_builder_large');
    const { page } = opened;
    try {
      const started = Date.now();
      await page.reload();
      // A warm reload: the bundle is cached, so this times the builder, not the network.
      await expect
        .poll(() => page.locator('[data-step-row]').count(), { timeout: OPEN_MS * 2 })
        .toBe(LARGE);
      await page.locator('.react-flow__node').first().waitFor();
      const openMs = Date.now() - started;
      expect(openMs).toBeLessThanOrEqual(OPEN_MS);
      // Of 202 cards (the trigger and End make two more) only those in view are drawn (REQ-326).
      const cardsDrawn = await page.locator('.react-flow__node').count();
      expect(cardsDrawn).toBeGreaterThan(0);
      expect(cardsDrawn).toBeLessThan(LARGE + 2);

      await page.evaluate(() => {
        // The default threshold is 104 ms; 16 ms (one frame) is the lowest the API takes.
        const init: PerformanceObserverInit & { durationThreshold: number } = {
          type: 'event',
          durationThreshold: 16,
        };
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) window.__events?.push(e.duration);
        }).observe(init);
      });
      await tabTo(page, /^button "App or API s1 notify"/, TABS_TO_STEPS);
      const first = await slowest(page, async () => {
        await press(page, 'Enter');
        await page.getByRole('heading', { level: 2, name: 'Step s1' }).waitFor();
      });
      const last = await slowest(page, async () => {
        await press(page, 'End');
        await press(page, 'Enter');
        await page.getByRole('heading', { level: 2, name: 'Step s200' }).waitFor();
      });
      await tabTo(page, /^textbox "Message/);
      await press(page, 'End');
      const keys: number[] = [];
      for (const key of ' then done') {
        keys.push(await slowest(page, () => page.keyboard.type(key)));
      }
      expect(first, 'selecting the first step').toBeLessThanOrEqual(SELECT_MS);
      expect(last, 'jumping to and selecting the last step').toBeLessThanOrEqual(SELECT_MS);
      expect(Math.max(...keys), `key press events: ${keys.join(', ')} ms`).toBeLessThanOrEqual(
        KEY_MS,
      );
      await expect
        .poll(() => page.getByRole('textbox', { name: /^Message/ }).inputValue())
        .toBe('Step s200 then done');
      await expectKeyboardOnly(page);
      await expectClean(opened);
    } finally {
      await page.close();
    }
  }, 120_000);

  it('REQ-326: Find a step brings a card out of view onto the canvas and focuses it, and End reaches the last card', async () => {
    const opened = await openBuilder('wf_builder_large');
    const { page } = opened;
    try {
      const canvas = page.getByRole('group', { name: 'Builder canvas' });
      const cardOf = (id: string) => canvas.locator(`.react-flow__node[data-id="${id}"]`);
      await page
        .locator('[data-step-row]')
        .nth(LARGE - 1)
        .waitFor();
      await canvas.locator('.react-flow__node').first().waitFor();
      await tabTo(page, /^button "Zoom in"/, TABS_TO_STEPS);
      await press(page, 'Enter');
      await press(page, 'Enter');
      await expect.poll(() => cardOf('s150').count()).toBe(0);
      await tabTo(page, /^combobox "Find a step"/, TABS_TO_STEPS);
      await page.keyboard.type('s150');
      await page.getByRole('option', { name: 's150' }).waitFor();
      await press(page, 'Enter');
      await expect
        .poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-id')))
        .toBe('s150');
      expect(await cardOf('s150').getAttribute('tabindex')).toBe('0');
      // The arrow keys and End move to cards React Flow hasn't drawn yet.
      await press(page, 'End');
      await expect
        .poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-id')))
        .toBe('s200');
      await press(page, 'Home');
      await expect
        .poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-id')))
        .toBe('\u0000trigger');
      await expectKeyboardOnly(page);
      await expectClean(opened);
    } finally {
      await page.close();
    }
  }, 120_000);
});
