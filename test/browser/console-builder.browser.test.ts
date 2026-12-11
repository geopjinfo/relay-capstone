import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TemplateDetail, Workflow } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../apps/api/test/support/api-harness.js';
import { adminSession } from './support/console-session.js';
import {
  expectClean,
  expectKeyboardOnly,
  focused,
  openConsole as openSignedIn,
  press,
  tabTo,
  typeText,
  type OpenOptions,
  type Opened,
  type Theme,
} from './support/builder-page.js';

// The builder in a real browser (REQ-332): keyboard-only flows from blank and from a template,
// axe in both themes, the console CSP with motion on, and a 200-step workflow. The flow from plain
// English waits for the describe flow (REQ-328), D-1160 and D-1632.
const CONSOLE_DIR = fileURLToPath(new URL('../../apps/console/dist/', import.meta.url));
const consoleRequire = createRequire(new URL('../../apps/console/package.json', import.meta.url));
const axeSource = readFileSync(consoleRequire.resolve('axe-core/axe.min.js'), 'utf8');
const wcagTags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa'];
const themes: readonly Theme[] = ['light', 'dark'];
const LIMITS = { max_steps: 10, timeout_seconds: 60, max_ai_tokens: 0 };
const LARGE = 200;

let harness: ApiHarness | undefined;
let browser: Browser | undefined;
let origin = '';
let session = '';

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
  // Three cards for the glide check (REQ-355), edited by that test alone.
  await create({
    id: 'wf_builder_glide',
    name: 'Glide',
    trigger: { type: 'manual' },
    entry: 'g1',
    limits: LIMITS,
    nodes: [notify('g1', 'g2'), notify('g2', 'g3'), notify('g3', null)],
  });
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

async function openBuilder(id: string, options: OpenOptions = {}): Promise<Opened> {
  const opened = await openConsole(`#/workflows/${id}/builder`, options);
  await opened.page.getByRole('heading', { level: 1, name: /^Builder:/ }).waitFor();
  await opened.page.locator('[data-step-row]').first().waitFor();
  return opened;
}

function openConsole(hash: string, options: OpenOptions = {}): Promise<Opened> {
  if (browser === undefined) throw new Error('browser not started');
  return openSignedIn({ browser, origin, session }, hash, options);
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

      // Focus is on Redo. Publish ends the builder's title row in the top bar (D-2355, D-2364);
      // the shell's search, live and account controls sit between it and the tools row.
      await press(page, 'Shift+Tab');
      expect(await focused(page)).toMatch(/^button "Undo"/);
      await tabTo(page, /^button "Publish…"/, 8, 'Shift+Tab');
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
  // A dialog fades in even under reduced motion, and axe samples colours mid-fade (#1024's
  // picker chips read as low contrast under load). Wait for every finite entrance to finish.
  await page.evaluate(async () => {
    const entrances = document
      .getAnimations()
      .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity);
    await Promise.allSettled(entrances.map((a) => a.finished));
  });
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
// REQ-326, from 150 to 300 ms a key press before it (EXPERIMENTS E-022, D-1240). A key press is 16
// to 32 ms since D-1902, which keeps a press from redrawing the other 199 steps.
const OPEN_MS = 3_000;
const SELECT_MS = 200;
const KEY_MS = 200;
// The canvas is one stop, so the Steps list is a few dozen presses in, not 400 (REQ-326).
const TABS_TO_STEPS = 40;

/**
 * The longest input event (keydown to the next paint) the interaction caused, in ms. Event Timing
 * reports only events of 16 ms or more, so an interaction with no entry took under 16 ms: `landed`
 * must then show its result on the page, or a press that never happened would pass any ceiling.
 */
async function slowest(
  page: Page,
  act: () => Promise<void>,
  landed: () => Promise<boolean>,
): Promise<number> {
  await page.evaluate(() => {
    window.__events = [];
  });
  await act();
  await expect.poll(landed, { message: 'the interaction never showed on the page' }).toBe(true);
  // Entries arrive after the frame that paints the result, and a later key in the same act (End,
  // then Enter) can report a frame or two after the first.
  await page.waitForTimeout(300);
  return page.evaluate(() => Math.max(0, ...(window.__events ?? [])));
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
      const heading = (name: string) => () =>
        page.getByRole('heading', { level: 2, name }).isVisible();
      const first = await slowest(
        page,
        async () => {
          await press(page, 'Enter');
        },
        heading('Step s1'),
      );
      const last = await slowest(
        page,
        async () => {
          await press(page, 'End');
          await press(page, 'Enter');
        },
        heading('Step s200'),
      );
      await tabTo(page, /^textbox "Message/);
      await press(page, 'End');
      const message = page.getByRole('textbox', { name: /^Message/ });
      const keys: number[] = [];
      let typed = 'Step s200';
      for (const key of ' then done') {
        typed += key;
        const now = typed;
        keys.push(
          await slowest(
            page,
            () => page.keyboard.type(key),
            async () => (await message.inputValue()) === now,
          ),
        );
      }
      // The observer works: selecting a step of 200 always takes a frame or more.
      expect(first, 'an Event Timing entry for selecting the first step').toBeGreaterThan(0);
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

  it('REQ-518: with only the cards in view drawn, an arrow move keeps the moved card drawn, focused and in view', async () => {
    const opened = await openBuilder('wf_builder_large');
    const { page } = opened;
    try {
      const canvas = page.getByRole('group', { name: 'Builder canvas' });
      const card = canvas.locator('.react-flow__node[data-id="s150"]');
      const focusedId = () =>
        page.evaluate(() => document.activeElement?.getAttribute('data-id') ?? null);
      // The card's flow position, from the transform React Flow writes.
      const placeOf = async () => {
        const transform = await card.evaluate((el) =>
          el instanceof HTMLElement ? el.style.transform : '',
        );
        const m = /translate\((-?[\d.]+)px(?:, ?(-?[\d.]+)px)?\)/.exec(transform);
        if (m === null) throw new Error(`no translate in ${transform}`);
        return { x: Number(m[1]), y: Number(m[2] ?? '0') };
      };
      const inView = async () => {
        const [box, frame] = await Promise.all([card.boundingBox(), canvas.boundingBox()]);
        if (box === null || frame === null) return false;
        return (
          box.x >= frame.x &&
          box.y >= frame.y &&
          box.x + box.width <= frame.x + frame.width &&
          box.y + box.height <= frame.y + frame.height
        );
      };
      await page
        .locator('[data-step-row]')
        .nth(LARGE - 1)
        .waitFor();
      await tabTo(page, /^combobox "Find a step"/, TABS_TO_STEPS);
      await page.keyboard.type('s150');
      await page.getByRole('option', { name: 's150' }).waitFor();
      await press(page, 'Enter');
      await expect.poll(focusedId).toBe('s150');
      await press(page, 'Enter');
      await expect.poll(() => card.getAttribute('class')).toMatch(/\bselected\b/);
      const home = await placeOf();
      await press(page, 'ArrowRight');
      await expect.poll(placeOf).toEqual({ x: home.x + 16, y: home.y });
      // Far past the bottom of the view (the canvas opens at 0.2 zoom, so 60 presses of 64 px
      // is over 760 screen px): the view follows, so the card stays drawn and in view. Sent back
      // to back, as a loaded machine delivers them: an eased pan fell behind, React Flow dropped
      // the card and its focus, and the rest of the presses went nowhere (#1129).
      for (let i = 0; i < 60; i++) await page.keyboard.press('Shift+ArrowDown');
      await expect.poll(placeOf).toEqual({ x: home.x + 16, y: home.y + 60 * 64 });
      await expect.poll(inView).toBe(true);
      expect(await focusedId()).toBe('s150');
      expect(await card.getAttribute('class')).toMatch(/\bselected\b/);
      await expectKeyboardOnly(page);
      await expectClean(opened);
    } finally {
      await page.close();
    }
  }, 120_000);
});

describe('builder canvas motion (REQ-355)', () => {
  it('REQ-355: after Tidy a hand-moved card glides back through the places in between, not in one jump', async () => {
    const opened = await openBuilder('wf_builder_glide');
    const { page } = opened;
    try {
      const canvas = page.getByRole('group', { name: 'Builder canvas' });
      const card = canvas.locator('.react-flow__node[data-id="g2"]');
      await card.waitFor();
      // Move the card well off its laid-out place by keyboard, so Tidy has somewhere to send it.
      await card.focus();
      await press(page, 'Enter');
      await expect.poll(() => card.getAttribute('class')).toMatch(/\bselected\b/);
      for (let i = 0; i < 6; i++) await press(page, 'Shift+ArrowRight');
      // The flow x React Flow writes inline, and the x the browser is painting right now.
      const xs = () =>
        card.evaluate((el) => ({
          target: new DOMMatrix(el instanceof HTMLElement ? el.style.transform : 'none').e,
          painted: new DOMMatrix(getComputedStyle(el).transform).e,
        }));
      await expect.poll(async () => (await xs()).painted).toBe((await xs()).target);
      const moved = (await xs()).target;
      // Press Tidy and sample the painted x every frame for half a second.
      const samples = await page.evaluate(async () => {
        const node = document.querySelector('.react-flow__node[data-id="g2"]');
        const tidy = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Tidy');
        if (!(node instanceof HTMLElement) || tidy === undefined)
          throw new Error('no card or Tidy');
        tidy.click();
        const seen: number[] = [];
        const start = performance.now();
        while (performance.now() - start < 500) {
          await new Promise((resolve) => requestAnimationFrame(resolve));
          seen.push(new DOMMatrix(getComputedStyle(node).transform).e);
        }
        return seen;
      });
      const home = (await xs()).target;
      expect(home).not.toBe(moved);
      const lo = Math.min(home, moved);
      const hi = Math.max(home, moved);
      // At least one frame painted the card part way, and the last frame is at its new place.
      expect(samples.some((x) => x > lo + 1 && x < hi - 1)).toBe(true);
      expect(samples.at(-1)).toBeCloseTo(home, 0);
      await expectClean(opened);
    } finally {
      await page.close();
    }
  }, 120_000);
});
