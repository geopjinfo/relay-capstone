import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Workflow, WorkflowDefinition } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../apps/api/test/support/api-harness.js';
import { adminSession } from './support/console-session.js';
import {
  expectClean,
  expectKeyboardOnly,
  focused,
  openConsole,
  press,
  tabTo,
  typeText,
  type ConsoleTarget,
  type Opened,
} from './support/builder-page.js';

// The G7b exit checks (REQ-332): the two pack seeds built from blank with the keyboard alone in
// the Simple view, then compared with the seeds step for step. Step ids are the builder's own, so
// the comparison renames them in walk order first.
const CONSOLE_DIR = fileURLToPath(new URL('../../apps/console/dist/', import.meta.url));
const SEEDS = new URL('../../pack/data/seed_workflows.json', import.meta.url);

let harness: ApiHarness | undefined;
let target: ConsoleTarget | undefined;

function h(): ApiHarness {
  if (harness === undefined) throw new Error('api not started');
  return harness;
}

function t(): ConsoleTarget {
  if (target === undefined) throw new Error('browser not started');
  return target;
}

beforeAll(async () => {
  harness = await startApi({
    consoleDir: CONSOLE_DIR,
    env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true', RELAY_TEMPLATES: 'true' },
  });
  const session = await adminSession(h(), 'blank-builder@example.com');
  const bound = await h().app.listen({ host: '127.0.0.1', port: 0 });
  const browser: Browser = await chromium.launch();
  target = { browser, origin: `http://localhost:${new URL(bound).port}`, session };
}, 120_000);

afterAll(async () => {
  try {
    await target?.browser.close();
  } finally {
    await harness?.close();
  }
});

/** What the comparison reads: a saved definition (secrets redacted) or a seed's. */
interface Definition {
  entry: string;
  trigger: { type: string };
  nodes: readonly Workflow['definition']['nodes'][number][];
}

interface Step {
  id: string;
  type: string;
  params: Record<string, unknown>;
  next?: string | null;
  on_true?: string | null;
  on_false?: string | null;
}

interface Canonical {
  entry: string;
  trigger: string;
  nodes: Step[];
}

function seed(id: string): Definition {
  const parsed: unknown = JSON.parse(readFileSync(SEEDS, 'utf8'));
  const list: unknown =
    typeof parsed === 'object' && parsed !== null ? Reflect.get(parsed, 'workflows') : parsed;
  if (!Array.isArray(list)) throw new Error('seed file has no workflow list');
  const found: unknown = list.find(
    (w: unknown) => typeof w === 'object' && w !== null && Reflect.get(w, 'id') === id,
  );
  if (found === undefined) throw new Error(`no seed ${id}`);
  return WorkflowDefinition.parse(found);
}

/** The definition with step ids replaced by their place in a walk from the entry. */
function canonical(def: Definition): Canonical {
  const byId = new Map(def.nodes.map((n) => [n.id, n]));
  const names = new Map<string, string>();
  const walk = (id: string | null | undefined): void => {
    if (id == null || names.has(id)) return;
    const node = byId.get(id);
    if (node === undefined) throw new Error(`step ${id} is not defined`);
    names.set(id, `step${String(names.size + 1)}`);
    walk(node.next);
    walk(node.on_true);
    walk(node.on_false);
  };
  walk(def.entry);
  const rename = (id: string | null | undefined): string | null =>
    id == null ? null : (names.get(id) ?? `unreached:${id}`);
  const text = (value: unknown): unknown =>
    typeof value === 'string'
      ? value.replace(/\{\{nodes\.([^.}]+)\./g, (_, id: string) => `{{nodes.${rename(id) ?? id}.`)
      : value;
  const nodes = [...byId.values()]
    .map((n): Step => ({
      id: rename(n.id) ?? n.id,
      type: n.type,
      params: Object.fromEntries(Object.entries(n.params ?? {}).map(([k, v]) => [k, text(v)])),
      ...(n.type === 'condition'
        ? { on_true: rename(n.on_true), on_false: rename(n.on_false) }
        : { next: rename(n.next) }),
    }))
    .sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
  return { entry: rename(def.entry) ?? '', trigger: def.trigger.type, nodes };
}

/** A JSON object's field, read without trusting its shape. */
function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
}

function entries(value: unknown): [string, unknown][] {
  return typeof value === 'object' && value !== null ? Object.entries(value) : [];
}

function withoutAiParams(def: Canonical): Canonical {
  return {
    ...def,
    nodes: def.nodes.map((n) => (n.type === 'ai' ? { ...n, params: {} } : n)),
  };
}

async function read(id: string): Promise<Workflow> {
  const res = await h().app.inject({ method: 'GET', url: `/workflows/${id}`, headers: AUTH });
  expect(res.statusCode, res.body).toBe(200);
  return Workflow.parse(res.json());
}

/** Start blank from New workflow, and return the new draft's id. */
async function startBlank(page: Page): Promise<string> {
  await page.getByRole('heading', { level: 1 }).first().waitFor();
  await tabTo(page, /^button "Start blank"/);
  await press(page, 'Enter');
  await page.getByRole('heading', { level: 1, name: 'Builder: Untitled workflow' }).waitFor();
  const id = /#\/workflows\/(wf_[a-z0-9]+)\/builder$/.exec(page.url())?.[1];
  if (id === undefined) throw new Error(`not on a builder page: ${page.url()}`);
  return id;
}

/** Runs start from a webhook: the radios wrap, so Down from Manual (the last) picks Webhook. */
async function useWebhook(page: Page): Promise<void> {
  await tabTo(page, /^radio "Manual: started from the console or the API" \[checked\]/, 200);
  await press(page, 'ArrowDown');
  await expect.poll(() => focused(page)).toMatch(/^radio "Webhook: .*\[checked\]/);
}

/** Open the step picker from `opener`, filter, take the first match, and return the new id. */
async function addStep(page: Page, opener: RegExp, filter: string): Promise<string> {
  await tabTo(page, opener, 200);
  await press(page, 'Enter');
  const picker = page.getByRole('alertdialog', { name: 'Add a step' });
  await picker.waitFor();
  expect(await focused(page)).toMatch(/^searchbox "Filter steps"/);
  await typeText(page, filter);
  await press(page, 'ArrowDown');
  await press(page, 'Enter');
  await picker.waitFor({ state: 'hidden' });
  await expect.poll(() => focused(page)).toMatch(/^heading "Step \S+" \[level=2\]/);
  const id = /^heading "Step (\S+)"/.exec(await focused(page))?.[1];
  if (id === undefined) throw new Error('no step heading');
  return id;
}

async function shiftTabTo(page: Page, want: RegExp, limit = 40): Promise<void> {
  for (let i = 0; i < limit; i++) {
    await press(page, 'Shift+Tab');
    if (want.test(await focused(page))) return;
  }
  throw new Error(`Shift+Tab never reached ${String(want)}`);
}

async function fill(page: Page, field: RegExp, text: string): Promise<void> {
  await tabTo(page, field);
  await page.keyboard.press('ControlOrMeta+A');
  await typeText(page, text);
}

/** A native select moved by arrow keys, as a keyboard user does it. */
async function choose(page: Page, field: RegExp, downs: number): Promise<void> {
  await tabTo(page, field);
  for (let i = 0; i < downs; i++) await press(page, 'ArrowDown');
}

/** Insert a value through the data picker that `opener` opens. */
async function insertData(page: Page, opener: RegExp, filter: string): Promise<void> {
  await tabTo(page, opener);
  await press(page, 'Enter');
  const picker = page.getByRole('alertdialog', { name: /^Insert data into/ });
  await picker.waitFor();
  await typeText(page, filter);
  await press(page, 'ArrowDown');
  await press(page, 'Enter');
  await picker.waitFor({ state: 'hidden' });
}

async function publish(page: Page): Promise<void> {
  await tabTo(page, /^button "Publish…"/, 250);
  await press(page, 'Enter');
  const dialog = page.getByRole('alertdialog', { name: 'Publish workflow' });
  await dialog.waitFor();
  const button = dialog.getByRole('button', { name: 'Publish', exact: true });
  await expect.poll(() => button.isEnabled(), { timeout: 10_000 }).toBe(true);
  await tabTo(page, /^button "Publish"/);
  await press(page, 'Enter');
  await dialog.waitFor({ state: 'hidden' });
}

async function openNew(): Promise<Opened> {
  return openConsole(t(), '#/new', { view: 'simple' });
}

describe('builds from blank in the Simple view (REQ-332, G7b)', () => {
  it('REQ-332: builds the expense approval seed from blank with the keyboard alone and publishes it', async () => {
    const opened = await openNew();
    const { page } = opened;
    try {
      const id = await startBlank(page);
      await useWebhook(page);

      await addStep(page, /^button "Add a step at the start"/, 'condition');
      await fill(page, /^textbox "Value"/, '{{trigger.body.amount_usd}}');
      // Pick one, is, is not, is more than.
      await choose(page, /^combobox "Comparison"/, 3);
      await fill(page, /^textbox "Compare with"/, '100');

      await addStep(page, /^button "Add a step on Yes"/, 'approval');
      await fill(
        page,
        /^textbox "Message to the approver/,
        'Expense of ${{trigger.body.amount_usd}} from {{trigger.body.employee_email}}: {{trigger.body.description}}',
      );

      await addStep(page, /^button "Add a step on Then"/, 'Send a message');
      await choose(page, /^combobox "Send by"/, 1);
      await fill(page, /^textbox "To"/, '{{trigger.body.employee_email}}');
      await fill(page, /^textbox "Subject"/, 'Expense approved');
      await fill(
        page,
        /^textbox "Message"/,
        'Your expense of ${{trigger.body.amount_usd}} ({{trigger.body.description}}) was approved after review.',
      );

      await addStep(page, /^button "Add step on No of /, 'Send a message');
      await choose(page, /^combobox "Send by"/, 1);
      await fill(page, /^textbox "To"/, '{{trigger.body.employee_email}}');
      await fill(page, /^textbox "Subject"/, 'Expense auto-approved');
      await fill(
        page,
        /^textbox "Message"/,
        'Your expense of ${{trigger.body.amount_usd}} ({{trigger.body.description}}) was auto-approved.',
      );

      await publish(page);
      const saved = await read(id);
      expect(saved.status).toBe('published');
      expect(canonical(saved.definition)).toEqual(canonical(seed('wf_expense_approval')));
      await expectKeyboardOnly(page);
      await expectClean(opened);
    } finally {
      await page.close();
    }
  }, 180_000);

  it('REQ-332: builds the support triage seed from blank with the keyboard alone and publishes it', async () => {
    const opened = await openNew();
    const { page } = opened;
    try {
      const id = await startBlank(page);
      await useWebhook(page);

      // A saved trigger sample is what fills the data picker with the input's fields.
      await fill(
        page,
        /^textbox "Sample trigger body \(JSON\)"/,
        '{"message":"The charger arrived broken, I want my money back.","order_id":"ord_1001","customer_email":"sam@example.com"}',
      );
      await fill(page, /^textbox "Sample name"/, 'Broken charger');
      await tabTo(page, /^button "Save as a sample"/);
      await press(page, 'Enter');
      await page.getByRole('option', { name: /^Broken charger/ }).waitFor({ state: 'attached' });

      const classify = await addStep(page, /^button "Add a step at the start"/, 'Ask AI');
      await fill(
        page,
        /^textbox "Instructions"/,
        'You are a support ticket classifier for an electronics store. Classify the customer message.',
      );
      await insertData(page, /^button "Add an input/, 'message');
      await insertData(page, /^button "Add an input/, 'order_id');
      // Each answer: add it, then walk back to its Key, the last one on the step.
      const answer = async (key: string, kindDowns: number): Promise<void> => {
        await tabTo(page, /^button "Add an answer"/);
        await press(page, 'Enter');
        await shiftTabTo(page, /^textbox "Key"/);
        await page.keyboard.press('ControlOrMeta+A');
        await typeText(page, key);
        await choose(page, /^combobox "Kind"/, kindDowns);
      };
      const choices = async (field: string, values: readonly string[]): Promise<void> => {
        for (const [i, value] of values.entries()) {
          const choice = new RegExp(`^textbox "Choice ${String(i + 1)}"`);
          if (i < 2) {
            // A new choice answer starts with yes and no.
            await fill(page, choice, value);
            continue;
          }
          // The new choice lands above the button, which keeps focus.
          await tabTo(page, new RegExp(`^button "Add a choice to ${field}"`));
          await press(page, 'Enter');
          await shiftTabTo(page, choice);
          await page.keyboard.press('ControlOrMeta+A');
          await typeText(page, value);
        }
      };
      // Text, Choice, Number, Whole number, Yes or no.
      await answer('category', 1);
      await choices('category', ['refund_request', 'complaint', 'question']);
      await answer('priority', 1);
      await choices('priority', ['low', 'medium', 'high']);
      await answer('summary', 0);
      await fill(page, /^textbox "Longest answer, in characters"/, '300');

      const route = await addStep(page, /^button "Add a step on Then"/, 'condition');
      await insertData(page, /^button "Insert data into Value/, 'category');
      await choose(page, /^combobox "Comparison"/, 1);
      // The value is a choice, so Compare with offers its choices: Pick one, then refund_request.
      await choose(page, /^combobox "Compare with"/, 1);

      await addStep(page, /^button "Add a step on Yes"/, 'approval');
      await fill(
        page,
        /^textbox "Message to the approver/,
        `Refund requested for order {{trigger.body.order_id}} ({{nodes.${classify}.output.priority}} priority): {{nodes.${classify}.output.summary}}`,
      );
      const refund = await addStep(page, /^button "Add a step on Then"/, 'Act on an order');
      await choose(page, /^combobox "Action/, 1);
      await fill(page, /^textbox "Order"/, '{{trigger.body.order_id}}');
      await addStep(page, /^button "Add a step on Then"/, 'Send a message');
      await choose(page, /^combobox "Send by"/, 1);
      await fill(page, /^textbox "To"/, '{{trigger.body.customer_email}}');
      await fill(page, /^textbox "Subject"/, 'Your refund for order {{trigger.body.order_id}}');
      await fill(
        page,
        /^textbox "Message"/,
        `Your refund has been approved and is on its way. Reference: {{nodes.${refund}.output.reference_id}}`,
      );

      await addStep(page, new RegExp(`^button "Add step on No of ${route}"`), 'Send a message');
      await choose(page, /^combobox "Send by"/, 2);
      await fill(page, /^textbox "To"/, '#support');
      await fill(
        page,
        /^textbox "Message"/,
        `[{{nodes.${classify}.output.priority}}] {{nodes.${classify}.output.category}} on order {{trigger.body.order_id}}: {{nodes.${classify}.output.summary}}`,
      );

      await publish(page);
      const saved = await read(id);
      expect(saved.status).toBe('published');
      // The composer writes its own fenced prompt and a described schema, so the AI step is
      // checked for what the seed's says; every other step must match the seed exactly.
      const built = canonical(saved.definition);
      const wanted = canonical(seed('wf_support_triage'));
      const ai = built.nodes.find((n) => n.type === 'ai');
      const seedAi = wanted.nodes.find((n) => n.type === 'ai');
      if (ai === undefined || seedAi === undefined) throw new Error('no AI step');
      expect(withoutAiParams(built)).toEqual(withoutAiParams(wanted));
      const prompt = String(ai.params['prompt']);
      expect(prompt).toContain('Classify the customer message.');
      expect(prompt).toContain('{{trigger.body.message}}');
      expect(prompt).toContain('{{trigger.body.order_id}}');
      const schema = ai.params['output_schema'];
      const properties = field(schema, 'properties');
      expect(
        entries(properties)
          .map(([key]) => key)
          .sort(),
      ).toEqual(['category', 'priority', 'summary']);
      for (const [key, want] of entries(field(seedAi.params['output_schema'], 'properties'))) {
        expect(field(properties, key), key).toMatchObject(Object.fromEntries(entries(want)));
      }
      expect(field(schema, 'required')).toEqual(
        expect.arrayContaining(['category', 'priority', 'summary']),
      );
      expect(field(schema, 'additionalProperties')).toBe(false);
      await expectKeyboardOnly(page);
      await expectClean(opened);
    } finally {
      await page.close();
    }
  }, 240_000);
});

async function createChain(id: string, size: number): Promise<void> {
  const nodes = Array.from({ length: size }, (_, i) => ({
    id: `s${String(i + 1)}`,
    type: 'notify',
    params: { channel: 'chat', to: '#ops', message: `Step s${String(i + 1)}` },
    next: i + 1 < size ? `s${String(i + 2)}` : null,
  }));
  const res = await h().app.inject({
    method: 'POST',
    url: '/workflows',
    headers: AUTH,
    payload: {
      id,
      name: `Chain of ${String(size)}`,
      trigger: { type: 'manual' },
      entry: 's1',
      limits: { max_steps: Math.max(size, 10), timeout_seconds: 60, max_ai_tokens: 0 },
      nodes,
    },
  });
  expect(res.statusCode, res.body).toBe(201);
}

async function openBuilder(id: string): Promise<Opened> {
  const opened = await openConsole(t(), `#/workflows/${id}/builder`, { view: 'simple' });
  await opened.page.getByRole('heading', { level: 1, name: /^Builder:/ }).waitFor();
  await opened.page.locator('[data-step-row]').first().waitFor();
  await opened.page.locator('.react-flow__node').first().waitFor();
  return opened;
}

describe('the builder under its CSP while editing on the canvas (REQ-332, G7b)', () => {
  it('REQ-332: dragging a card, Tidy, and copy and paste of steps cause no CSP violation, motion on', async () => {
    await createChain('wf_builder_canvas_csp', 3);
    const opened = await openBuilder('wf_builder_canvas_csp');
    const { page } = opened;
    const card = (id: string) => page.locator(`.react-flow__node[data-id="${id}"]`);
    const rows = page.locator('[data-step-row]');
    try {
      // The check means something only if the page runs under the console's own policy.
      const served = await page.request.get(`${t().origin}/console/`);
      const policy = served.headers()['content-security-policy'] ?? '';
      expect(policy).toMatch(/^default-src 'self';/);
      expect(policy).not.toMatch(/unsafe-inline|unsafe-eval/);
      const before = await card('s2').boundingBox();
      if (before === null) throw new Error('card s2 is not drawn');
      await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
      await page.mouse.down();
      await page.mouse.move(before.x + before.width / 2 + 160, before.y + before.height / 2 + 90, {
        steps: 12,
      });
      await page.mouse.up();
      const dragged = await card('s2').boundingBox();
      expect(dragged?.x).not.toBe(before.x);

      await page.getByRole('button', { name: 'Tidy' }).click();
      await expect.poll(async () => (await card('s2').boundingBox())?.x).not.toBe(dragged?.x);

      await page.getByRole('button', { name: /^App or API s1 notify/ }).click();
      await page.keyboard.press('ControlOrMeta+C');
      await page.getByText(/^Copied 1 step\.$/).waitFor();
      await page.keyboard.press('ControlOrMeta+V');
      await expect.poll(() => rows.count()).toBe(4);
      await expectClean(opened);
    } finally {
      await page.close();
    }
  }, 90_000);
});

declare global {
  interface Window {
    __frames?: number[];
    __framing?: boolean;
  }
}

async function frameTimes(page: Page, act: () => Promise<void>): Promise<number[]> {
  await page.evaluate(() => {
    const frames: number[] = [];
    window.__frames = frames;
    window.__framing = true;
    const tick = (at: number): void => {
      // A loop left from an earlier call sees a new list and stops.
      if (window.__frames !== frames || window.__framing !== true) return;
      frames.push(at);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await act();
  return page.evaluate(() => {
    window.__framing = false;
    const at = window.__frames ?? [];
    return at.slice(1).map((v, i) => v - (at[i] ?? v));
  });
}

// Headless Chromium paces requestAnimationFrame to a 60 Hz clock, so 16.7 ms is the floor and a
// longer gap is a frame the main thread missed. Measured at a 16.7 ms median and 58 to 60 fps while
// panning and zooming 200 steps, with no frame over 17 ms when a pan lets go (D-1737, D-1738).
const FRAME_MEDIAN_MS = 17.5;
const MIN_FPS = 55;
// One missed frame at most: the pointer up and the pan's last paint can land a vsync apart.
const RELEASE_FRAME_MS = 34;
// Dropping a card selects its step and draws its settings: an interaction, so the INP "good" line
// the size test uses. Measured at 70 to 80 ms once cards keep their measured size (D-1738).
const DROP_MS = 200;

function frameStats(gaps: readonly number[]): { median: number; fps: number; longest: number } {
  const sorted = [...gaps].sort((a, b) => a - b);
  const total = gaps.reduce((a, b) => a + b, 0);
  return {
    median: sorted[Math.floor(sorted.length / 2)] ?? Infinity,
    fps: total === 0 ? 0 : (gaps.length * 1000) / total,
    longest: sorted.at(-1) ?? Infinity,
  };
}

/** A point on the canvas with no card, edge or control on it, so a press there pans. */
async function emptySpot(page: Page): Promise<{ x: number; y: number }> {
  const spot = await page.evaluate(() => {
    const pane = document.querySelector('.react-flow__pane');
    if (pane === null) return null;
    const r = pane.getBoundingClientRect();
    for (let y = r.top + 40; y < r.bottom - 40; y += 20) {
      for (let x = r.left + 40; x < r.right - 160; x += 20) {
        if (document.elementFromPoint(x, y) === pane) return { x, y };
      }
    }
    return null;
  });
  if (spot === null) throw new Error('no empty spot on the canvas');
  return spot;
}

/** Counts cards React Flow adds to the page while `act` runs. */
async function cardsAdded(page: Page, act: () => Promise<void>): Promise<number> {
  await page.evaluate(() => {
    window.__added = 0;
    window.__watch?.disconnect();
    window.__watch = new MutationObserver((list) => {
      for (const m of list) {
        for (const n of m.addedNodes) {
          if (n instanceof HTMLElement && n.classList.contains('react-flow__node')) {
            window.__added = (window.__added ?? 0) + 1;
          }
        }
      }
    });
    const canvas = document.querySelector('.react-flow__nodes');
    if (canvas !== null) window.__watch.observe(canvas, { childList: true, subtree: true });
  });
  await act();
  return page.evaluate(() => {
    window.__watch?.disconnect();
    return window.__added ?? -1;
  });
}

declare global {
  interface Window {
    __added?: number;
    __watch?: MutationObserver;
  }
}

describe('a 200-step workflow on the canvas (REQ-332, G7b)', () => {
  it('REQ-332, REQ-326: panning and zooming 200 steps holds about 60 fps, letting go of a pan included', async () => {
    await createChain('wf_builder_fps', 200);
    const opened = await openBuilder('wf_builder_fps');
    const { page } = opened;
    try {
      await expect.poll(() => page.locator('[data-step-row]').count()).toBe(200);
      const { x, y } = await emptySpot(page);
      await page.mouse.move(x, y);
      await page.mouse.down();
      const pan = await frameTimes(page, async () => {
        for (let i = 1; i <= 60; i++) await page.mouse.move(x + i * 4, y + i * 2);
      });
      const release = await frameTimes(page, async () => {
        await page.mouse.up();
        await page.waitForTimeout(300);
      });
      const zoom = await frameTimes(page, async () => {
        for (let i = 0; i < 30; i++) {
          await page.mouse.wheel(0, i < 15 ? 60 : -60);
          await page.waitForTimeout(16);
        }
      });
      const panned = frameStats(pan);
      const zoomed = frameStats(zoom);
      const report = JSON.stringify({ panned, zoomed, release: frameStats(release) });
      expect(pan.length, report).toBeGreaterThan(20);
      expect(zoom.length, report).toBeGreaterThan(20);
      expect(panned.median, report).toBeLessThanOrEqual(FRAME_MEDIAN_MS);
      expect(zoomed.median, report).toBeLessThanOrEqual(FRAME_MEDIAN_MS);
      expect(panned.fps, report).toBeGreaterThanOrEqual(MIN_FPS);
      expect(zoomed.fps, report).toBeGreaterThanOrEqual(MIN_FPS);
      expect(frameStats(release).longest, report).toBeLessThanOrEqual(RELEASE_FRAME_MS);
      // A pan selects nothing, so no step's settings opened behind it.
      expect(await page.locator('.react-flow__node.selected').count()).toBe(0);
      await expectClean(opened);
    } finally {
      await page.close();
    }
  }, 120_000);

  it('REQ-332, REQ-326: dropping a card among 200 steps draws no card out of view and stays under 200 ms', async () => {
    await createChain('wf_builder_drop', 200);
    const opened = await openBuilder('wf_builder_drop');
    const { page } = opened;
    try {
      await expect.poll(() => page.locator('[data-step-row]').count()).toBe(200);
      // The canvas opens fitted round the middle, so take a step card that is drawn.
      const id = await page
        .locator('.react-flow__node[data-id^="s"]')
        .nth(2)
        .getAttribute('data-id');
      const card = page.locator(`.react-flow__node[data-id="${id ?? ''}"]`);
      const at = await card.boundingBox();
      if (at === null) throw new Error(`card ${String(id)} is not drawn`);
      const drawnBefore = await page.locator('.react-flow__node').count();
      await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
      await page.mouse.down();
      for (let i = 1; i <= 20; i++) {
        await page.mouse.move(at.x + at.width / 2 + i * 6, at.y + at.height / 2 + i * 3);
      }
      let drop: number[] = [];
      const added = await cardsAdded(page, async () => {
        drop = await frameTimes(page, async () => {
          await page.mouse.up();
          await page.waitForTimeout(300);
        });
      });
      // Before D-1738 a drop drew every card for a frame: about 180 added, 70 to 170 ms.
      expect(added).toBe(0);
      expect(frameStats(drop).longest, JSON.stringify(frameStats(drop))).toBeLessThanOrEqual(
        DROP_MS,
      );
      expect(await page.locator('.react-flow__node').count()).toBe(drawnBefore);
      await expect.poll(async () => (await card.boundingBox())?.x).not.toBe(at.x);
      await expectClean(opened);
    } finally {
      await page.close();
    }
  }, 120_000);
});
