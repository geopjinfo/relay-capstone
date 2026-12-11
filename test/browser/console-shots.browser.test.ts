import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Locator, type Page } from 'playwright';
import sharp from 'sharp';
import { expect, it } from 'vitest';
import { TriggerResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../apps/api/test/support/api-harness.js';
import { SHOT_MAX_BYTES, SHOTS, shotFile, THEMES, type ShotId } from '../../apps/site/src/shots.js';
import { spawnWorker } from '../harness/worker-process.js';
import { adminSession } from './support/console-session.js';

// The landing page's proof screenshots (REQ-398), taken from the real console: the api, a product
// worker and the pack's mock world on a fresh database, one support ticket through the seeded
// triage workflow. Only the model is a stand-in, so its answers are the same every time. Every
// ci:local run takes the shots and checks each screen still shows what its caption says;
// `pnpm --filter @relay/site shots:record` also writes them to the site as AVIF and WebP.

const RECORD = process.env['RELAY_RECORD_SHOTS'] === '1';
// CI keeps the shots it took as a build artifact (G7h), so a reviewer sees the screens as rendered.
const OUT = process.env['RELAY_SHOTS_OUT'];
const REPO = fileURLToPath(new URL('../../', import.meta.url));
const CONSOLE_DIST = `${REPO}apps/console/dist/`;
const SHOTS_DIR = `${REPO}apps/site/public/shots/`;
const SITE_HTML = `${REPO}apps/site/index.html`;
const TICKET = {
  order_id: 'ord_2002',
  customer_email: 'arjun@example.com',
  message:
    'The bluetooth speaker stopped working after two days. I have tried resetting it. I want my money back please.',
};
// The first answer picks a category the schema doesn't allow, so the AI step shows its one
// repair try; the second is the one the run acts on.
const ANSWERS = [
  { category: 'refund', priority: 'high', summary: 'Speaker stopped working after two days.' },
  {
    category: 'refund_request',
    priority: 'high',
    summary: 'Speaker stopped working after two days; customer wants a refund.',
  },
];
const DESKTOP = { width: 1280, height: 800 };
// The step timeline stretches to the page, so a narrower window keeps its text readable in the
// landing page's half-width slot.
const NARROW = { width: 880, height: 800 };
const PHONE = { width: 430, height: 932 };
const STEPS = ['classify', 'route', 'refund_gate', 'issue_refund', 'notify_customer'];
const SCALE = 2;

interface Stub {
  readonly url: string;
  stop(): Promise<void>;
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve(typeof address === 'object' && address !== null ? address.port : 0);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

/** An OpenAI-compatible model that gives ANSWERS in turn, then the last one again. */
async function startModel(): Promise<Stub> {
  let calls = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const answer = ANSWERS[Math.min(calls, ANSWERS.length - 1)];
      calls += 1;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          id: `cmpl_${String(calls)}`,
          object: 'chat.completion',
          created: 0,
          model: 'alpha-small',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: JSON.stringify(answer) },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 210, completion_tokens: 24, total_tokens: 234 },
        }),
      );
    });
  });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${String(port)}/v1`, stop: () => close(server) };
}

type World = Stub & { mode(mode: 'ok' | 'down'): Promise<void> };

// Long enough for python or node to shut down on a busy machine, well inside the test's limit.
const STOP_WAIT_MS = 10_000;

/** The part of a ChildProcess that stopping it needs, so a test can stand in a stuck one. */
interface Stoppable {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly pid?: number | undefined;
  kill(signal: NodeJS.Signals): boolean;
  once(event: 'exit', listener: () => void): unknown;
}

/**
 * Stops a child process and waits for it, also when it has already gone. One that outlives
 * SIGTERM gets SIGKILL and fails the stop, so a stuck child can't hang the suite (#554).
 */
function stopChild(child: Stoppable, waitMs = STOP_WAIT_MS): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      // Rejected before the kill, so the exit SIGKILL brings can't count as a clean stop.
      reject(
        new Error(
          `process ${String(child.pid)} did not exit within ${String(waitMs)} ms of SIGTERM; sent SIGKILL`,
        ),
      );
      child.kill('SIGKILL');
    }, waitMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

async function startWorldOnce(): Promise<World> {
  const probe = createServer();
  const port = await listen(probe);
  await close(probe);
  const child = spawn(
    'python3',
    ['-I', '-u', 'pack/scripts/mock_world.py', '--port', String(port)],
    { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const url = `http://127.0.0.1:${String(port)}`;
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('mock world did not start'));
      }, 10_000);
      child.stdout.on('data', (b: Buffer) => {
        if (b.toString('utf8').includes('Mock world on')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once('exit', () => {
        clearTimeout(timer);
        reject(new Error('mock world exited'));
      });
    });
  } catch (err) {
    await stopChild(child);
    throw err;
  }
  return {
    url,
    mode: async (mode) => {
      const res = await fetch(`${url}/admin/config`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      expect(res.status).toBe(200);
    },
    stop: () => stopChild(child),
  };
}

/**
 * The pack's mock world on a port of its own, not the drills' 9210, so ci:local's gate and the
 * drills never wait on this test. Another process can take the free port before python binds
 * it, so a failed start tries a new port.
 */
async function startWorld(): Promise<World> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await startWorldOnce();
    } catch (err) {
      if (attempt >= 3) throw err;
    }
  }
}

async function runStatus(h: ApiHarness, runId: string): Promise<string> {
  const res = await h.app.inject({ method: 'GET', url: `/runs/${runId}`, headers: AUTH });
  const body: unknown = res.json();
  return typeof body === 'object' && body !== null && 'status' in body ? String(body.status) : '';
}

async function waitForStatus(h: ApiHarness, runId: string, want: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  let status = await runStatus(h, runId);
  while (status !== want) {
    if (Date.now() > deadline || ['succeeded', 'failed', 'cancelled'].includes(status)) {
      throw new Error(`run ${runId} is ${status}, waited for ${want}`);
    }
    await new Promise((r) => setTimeout(r, 100));
    status = await runStatus(h, runId);
  }
}

interface Ids {
  readonly runId: string;
  readonly approvalId: string;
}

/** A locator's box, or the whole page ('page', for a screen whose buttons sit at its foot). */
async function shoot(page: Page, target: Locator | 'page' | null): Promise<Buffer> {
  await page.evaluate(async () => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    await document.fonts.ready;
  });
  if (target === null) return page.screenshot();
  if (target === 'page') return page.screenshot({ fullPage: true });
  return target.screenshot();
}

/** How many lines a locator's text is laid out on. */
function lineCount(target: Locator): Promise<number> {
  return target.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
  });
}

/** Opens the screen a shot frames, waits for the facts its caption names, and takes it. */
async function frame(page: Page, origin: string, id: ShotId, ids: Ids): Promise<Buffer> {
  const run = `${origin}/console/#/runs/${ids.runId}`;
  switch (id) {
    case 'timeline': {
      await page.goto(run);
      const table = page.getByRole('table', { name: 'Step timeline' });
      await table.getByText('Attempt 1 of step 4: HTTP 503, upstream_http').waitFor();
      await table.getByText('Attempt 2 of step 4: HTTP 200').waitFor();
      await table
        .getByText('Attempt 2 of step 1: model call 2 (repair): matched the schema')
        .waitFor();
      for (const node of STEPS) await table.getByText(node, { exact: true }).waitFor();
      expect(await table.getByText('Succeeded', { exact: true }).count()).toBe(STEPS.length);
      return shoot(page, table);
    }
    case 'inspector': {
      await page.goto(`${run}?step=4`);
      const panel = page.getByRole('region', { name: 'Step 4: issue_refund (order_action)' });
      await panel.getByText(`${ids.runId}:4`).waitFor();
      return shoot(page, panel);
    }
    case 'approval': {
      await page.goto(`${origin}/console/#/approve/${ids.approvalId}`);
      await page.getByText('Waiting for approval').waitFor();
      await page.getByText(/order ord_2002/).waitFor();
      await page.getByText('refund_gate, step 3').waitFor();
      await page.getByRole('button', { name: 'Approve' }).waitFor();
      await page.getByRole('button', { name: 'Reject' }).waitFor();
      // The header's queue position and Inbox link stay whole at phone width (#554).
      for (const part of [
        page.getByText(/of \d+ waiting/),
        page.getByRole('link', { name: 'Inbox' }),
      ])
        expect(await lineCount(part), await part.innerText()).toBe(1);
      return shoot(page, 'page');
    }
    case 'ai': {
      await page.goto(`${run}?step=1`);
      const panel = page.getByRole('region', { name: 'Step 1: classify (ai)' });
      await panel.getByRole('tab', { name: 'AI' }).click();
      await panel
        .getByText(/must be equal to one of the allowed values/)
        .first()
        .waitFor();
      await panel.getByText('Output matched the schema.').waitFor();
      // The decision card says it all: the first answer, why it failed, the repair that matched.
      return shoot(page, panel.getByRole('region', { name: 'AI decision' }));
    }
    case 'run': {
      await page.goto(`${run}?step=4`);
      await page.getByRole('heading', { name: `Run ${ids.runId}` }).waitFor();
      await page.getByRole('button', { name: 'Re-run' }).waitFor();
      await page.getByText('Steps').first().waitFor();
      await page.getByText('5 of 50').waitFor();
      await page.getByRole('heading', { name: 'Graph' }).waitFor();
      await page.getByRole('region', { name: 'Step 4: issue_refund (order_action)' }).waitFor();
      return shoot(page, null);
    }
  }
}

async function capture(
  browser: Browser,
  origin: string,
  token: string,
  ids: Ids,
  which: readonly ShotId[],
): Promise<Map<string, Buffer>> {
  const shots = new Map<string, Buffer>();
  for (const theme of THEMES) {
    for (const id of which) {
      const context = await browser.newContext({
        // The approval card is the phone screen (REQ-363); the rest are the desktop console.
        viewport: id === 'approval' ? PHONE : id === 'timeline' ? NARROW : DESKTOP,
        deviceScaleFactor: SCALE,
        colorScheme: theme,
        reducedMotion: 'reduce',
        // Times on screen read the same whoever records.
        timezoneId: 'UTC',
        locale: 'en-US',
      });
      await context.addCookies([
        {
          name: '__Host-relay_session',
          value: token,
          url: origin.replace('http:', 'https:'),
          secure: true,
          httpOnly: true,
        },
      ]);
      try {
        shots.set(`${id}-${theme}`, await frame(await context.newPage(), origin, id, ids));
      } finally {
        await context.close();
      }
    }
  }
  return shots;
}

/**
 * The best quality, from `start` down in steps of 5 to 50, whose file fits under the ceiling: a
 * dense screen (the run page) needs a little less than the rest (D-1834).
 */
async function underCeiling(
  encode: (quality: number) => { toBuffer(): Promise<Buffer> },
  start: number,
): Promise<Buffer> {
  for (let quality = start; quality >= 50; quality -= 5) {
    const out = await encode(quality).toBuffer();
    if (out.length < SHOT_MAX_BYTES) return out;
  }
  throw new Error(`no quality down to 50 fits under ${String(SHOT_MAX_BYTES)} bytes`);
}

/** Writes both formats, and sets each image's width and height to its CSS size. */
async function record(shots: ReadonlyMap<string, Buffer>): Promise<void> {
  mkdirSync(SHOTS_DIR, { recursive: true });
  let html = readFileSync(SITE_HTML, 'utf8');
  for (const { id } of SHOTS) {
    for (const theme of THEMES) {
      const png = shots.get(`${id}-${theme}`);
      if (png === undefined) throw new Error(`no ${id} ${theme} shot`);
      const avif = await underCeiling((quality) => sharp(png).avif({ quality, effort: 6 }), 55);
      const webp = await underCeiling((quality) => sharp(png).webp({ quality, effort: 6 }), 80);
      writeFileSync(`${SHOTS_DIR}${shotFile(id, theme, 'avif')}`, avif);
      writeFileSync(`${SHOTS_DIR}${shotFile(id, theme, 'webp')}`, webp);
    }
    const { width, height } = await sharp(shots.get(`${id}-light`)).metadata();
    const sized = new RegExp(`(<img\\s+data-shot="${id}"[^>]*?\\swidth=)"\\d+"(\\s+height=)"\\d+"`);
    expect(html, `${id} has no width and height to set`).toMatch(sized);
    html = html.replace(sized, `$1"${String(width / SCALE)}"$2"${String(height / SCALE)}"`);
  }
  writeFileSync(SITE_HTML, html);
}

/**
 * Shots whose size has moved from the one the landing page ships (D-1834): a layout change of
 * more than a line or two means re-recording (`pnpm --filter @relay/site shots:record`). A few
 * pixels of font hinting between machines is allowed.
 */
async function drift(shots: ReadonlyMap<string, Buffer>): Promise<string[]> {
  const html = readFileSync(SITE_HTML, 'utf8');
  const found: string[] = [];
  for (const { id } of SHOTS) {
    const tag = new RegExp(
      `<img\\s+data-shot="${id}"[^>]*?\\swidth="(\\d+)"\\s+height="(\\d+)"`,
    ).exec(html);
    const { width, height } = await sharp(shots.get(`${id}-light`)).metadata();
    const shipped = { width: Number(tag?.[1]), height: Number(tag?.[2]) };
    const now = { width: width / SCALE, height: height / SCALE };
    if (
      Math.abs(now.width - shipped.width) > 8 ||
      Math.abs(now.height - shipped.height) > Math.max(16, shipped.height * 0.04)
    ) {
      found.push(
        `${id}: shipped ${String(shipped.width)}x${String(shipped.height)}, now ${String(now.width)}x${String(now.height)}`,
      );
    }
  }
  return found;
}

it('REQ-398: the landing screenshots come from the seeded console, in light and dark', async () => {
  // Stopped last-started first, whatever step fails.
  const cleanups: (() => Promise<unknown>)[] = [];
  const stopFailures: string[] = [];
  try {
    const world = await startWorld();
    cleanups.push(() => world.stop());
    const model = await startModel();
    cleanups.push(() => model.stop());
    const h = await startApi({
      env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' },
      consoleDir: CONSOLE_DIST,
    });
    cleanups.push(() => h.close());
    const worker = spawnWorker('../../apps/worker/src/main.ts', {
      NODE_ENV: 'test',
      LOG_LEVEL: 'info',
      DATABASE_URL: h.tdb.url,
      WORKER_ID: 'console-shots',
      WORKER_POLL_MS: '100',
      // The first retry comes 3 to 6 s after the failed send (equal jitter), long past the
      // moment the test turns the order service back on, however busy the machine is.
      RETRY_BASE_MS: '6000',
      MOCK_WORLD_URL: world.url,
      AI_MODEL: 'alpha-small',
      AI_API_KEY: 'mock-key',
      AI_BASE_URL: model.url,
    });
    cleanups.push(() => worker.stop());
    await h.seed();
    const bound = await h.app.listen({ host: '127.0.0.1', port: 0 });
    const origin = `http://localhost:${new URL(bound).port}`;
    const token = await adminSession(h, 'maya@example.com', 'Maya Chen');
    const started = await h.app.inject({
      method: 'POST',
      url: '/workflows/wf_support_triage/trigger',
      headers: { ...AUTH, 'content-type': 'application/json' },
      payload: { input: TICKET },
    });
    expect(started.statusCode, started.body).toBe(202);
    const { run_id: runId } = TriggerResponse.parse(started.json());
    await waitForStatus(h, runId, 'waiting_approval');
    const pending = await h.app.inject({ method: 'GET', url: '/approvals', headers: AUTH });
    const listed: unknown = pending.json();
    const first: unknown = Array.isArray(listed) ? listed[0] : undefined;
    const approvalId =
      typeof first === 'object' && first !== null && 'id' in first ? String(first.id) : '';
    expect(approvalId).toMatch(/^apr_/);

    const browser = await chromium.launch();
    cleanups.push(() => browser.close());
    const ids = { runId, approvalId };
    // The approval card while the run waits on it; everything else once it has finished.
    const shots = await capture(browser, origin, token, ids, ['approval']);
    // The order service is down for the first send, so the step shows one key on two
    // attempts: a 503, then the 200.
    await world.mode('down');
    const decided = await h.app.inject({
      method: 'POST',
      url: `/approvals/${approvalId}/approve`,
      headers: { ...AUTH, 'content-type': 'application/json' },
      payload: {},
    });
    expect(decided.statusCode, decided.body).toBe(200);
    await worker.waitFor((line) => line['step_seq'] === 4 && 'retry_in_ms' in line, 20_000);
    await world.mode('ok');
    await waitForStatus(h, runId, 'succeeded');
    const rest = SHOTS.map((s) => s.id).filter((id) => id !== 'approval');
    for (const [key, png] of await capture(browser, origin, token, ids, rest)) {
      shots.set(key, png);
    }

    for (const { id } of SHOTS) {
      const sizes = await Promise.all(
        THEMES.map(async (theme) => {
          const { width, height } = await sharp(shots.get(`${id}-${theme}`)).metadata();
          return { width, height };
        }),
      );
      // Light and dark are the same screen, so one width and height on the page fits both.
      expect(sizes[1], id).toEqual(sizes[0]);
      expect(sizes[0]?.width, id).toBeGreaterThan(300 * SCALE);
    }
    if (RECORD) await record(shots);
    else
      expect(await drift(shots), 'the landing screenshots are stale; re-record them').toEqual([]);
    if (OUT !== undefined && OUT !== '') {
      mkdirSync(OUT, { recursive: true });
      for (const [key, png] of shots) writeFileSync(`${OUT}/${key}.png`, png);
    }
  } finally {
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup();
      } catch (err) {
        stopFailures.push(err instanceof Error ? err.message : String(err));
      }
    }
  }
  // After a failed test its own error is the one reported; after a passing one, a stop that
  // failed still fails it.
  expect(stopFailures).toEqual([]);
}, 240_000);

it('REQ-398: stopping a child that ignores SIGTERM kills it and fails instead of hanging', async () => {
  const signals: string[] = [];
  const events = new EventEmitter();
  const stuck: Stoppable = {
    exitCode: null,
    signalCode: null,
    pid: 4242,
    kill: (signal) => {
      signals.push(signal);
      if (signal === 'SIGKILL') events.emit('exit', null, 'SIGKILL');
      return true;
    },
    once: (event, listener) => events.once(event, listener),
  };
  await expect(stopChild(stuck, 50)).rejects.toThrow(
    'process 4242 did not exit within 50 ms of SIGTERM; sent SIGKILL',
  );
  expect(signals).toEqual(['SIGTERM', 'SIGKILL']);
});
