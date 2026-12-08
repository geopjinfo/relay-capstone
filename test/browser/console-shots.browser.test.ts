import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Locator, type Page } from 'playwright';
import sharp from 'sharp';
import { expect, it } from 'vitest';
import { TriggerResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../apps/api/test/support/api-harness.js';
import { SHOTS, shotFile, THEMES, type ShotId } from '../../apps/site/src/shots.js';
import { spawnWorker } from '../harness/worker-process.js';
import { adminSession } from './support/console-session.js';

// The landing page's proof screenshots (REQ-398), taken from the real console: the api, a product
// worker and the pack's mock world on a fresh database, one support ticket through the seeded
// triage workflow. Only the model is a stand-in, so its answers are the same every time. Every
// ci:local run takes the shots and checks each screen still shows what its caption says;
// `pnpm --filter @relay/site shots:record` also writes them to the site as AVIF and WebP.

const RECORD = process.env['RELAY_RECORD_SHOTS'] === '1';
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
const PHONE = { width: 390, height: 844 };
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

/**
 * The pack's mock world on a port of its own, not the drills' 9210, so ci:local's gate and the
 * drills never wait on this test.
 */
async function startWorld(): Promise<Stub & { mode(mode: 'ok' | 'down'): Promise<void> }> {
  const probe = createServer();
  const port = await listen(probe);
  await close(probe);
  const child = spawn(
    'python3',
    ['-I', '-u', 'pack/scripts/mock_world.py', '--port', String(port)],
    { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const url = `http://127.0.0.1:${String(port)}`;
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
    stop: async () => {
      const exited = new Promise<void>((resolve) => {
        child.once('exit', () => {
          resolve();
        });
      });
      child.kill('SIGTERM');
      await exited;
    },
  };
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

async function shoot(page: Page, target: Locator | null): Promise<Buffer> {
  await page.evaluate(async () => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    await document.fonts.ready;
  });
  return target === null ? page.screenshot() : target.screenshot();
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
      await page.getByRole('button', { name: 'Approve' }).waitFor();
      await page.getByRole('button', { name: 'Reject' }).waitFor();
      return shoot(page, null);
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
      return shoot(page, panel);
    }
    case 'run': {
      await page.goto(`${run}?step=4`);
      await page.getByRole('heading', { name: `Run ${ids.runId}` }).waitFor();
      await page.getByRole('button', { name: 'Re-run' }).waitFor();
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
        viewport: id === 'approval' ? PHONE : DESKTOP,
        deviceScaleFactor: SCALE,
        colorScheme: theme,
        reducedMotion: 'reduce',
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

/** Writes both formats, and sets each image's width and height to its CSS size. */
async function record(shots: ReadonlyMap<string, Buffer>): Promise<void> {
  mkdirSync(SHOTS_DIR, { recursive: true });
  let html = readFileSync(SITE_HTML, 'utf8');
  for (const { id } of SHOTS) {
    for (const theme of THEMES) {
      const png = shots.get(`${id}-${theme}`);
      if (png === undefined) throw new Error(`no ${id} ${theme} shot`);
      const avif = await sharp(png).avif({ quality: 55, effort: 6 }).toBuffer();
      const webp = await sharp(png).webp({ quality: 80, effort: 6 }).toBuffer();
      writeFileSync(`${SHOTS_DIR}${shotFile(id, theme, 'avif')}`, avif);
      writeFileSync(`${SHOTS_DIR}${shotFile(id, theme, 'webp')}`, webp);
    }
    const { width, height } = await sharp(shots.get(`${id}-light`)).metadata();
    html = html.replace(
      new RegExp(`(<img\\s+data-shot="${id}"[^>]*?\\swidth=)"\\d+"(\\s+height=)"\\d+"`),
      `$1"${String(width / SCALE)}"$2"${String(height / SCALE)}"`,
    );
  }
  writeFileSync(SITE_HTML, html);
}

it('REQ-398: the landing screenshots come from the seeded console, in light and dark', async () => {
  const world = await startWorld();
  const model = await startModel();
  const h = await startApi({
    env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' },
    consoleDir: CONSOLE_DIST,
  });
  const worker = spawnWorker('../../apps/worker/src/main.ts', {
    NODE_ENV: 'test',
    LOG_LEVEL: 'info',
    DATABASE_URL: h.tdb.url,
    WORKER_ID: 'console-shots',
    WORKER_POLL_MS: '100',
    RETRY_BASE_MS: '500',
    MOCK_WORLD_URL: world.url,
    AI_MODEL: 'alpha-small',
    AI_API_KEY: 'mock-key',
    AI_BASE_URL: model.url,
  });
  let browser: Browser | undefined;
  try {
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

    browser = await chromium.launch();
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
    await waitForStatus(h, runId, 'succeeded').catch((err: unknown) => {
      writeFileSync('/tmp/shots-worker.log', worker.lines.map((l) => JSON.stringify(l)).join('\n'));
      throw err;
    });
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
  } finally {
    await browser?.close();
    await worker.stop();
    await h.close();
    await world.stop();
    await model.stop();
  }
}, 240_000);
