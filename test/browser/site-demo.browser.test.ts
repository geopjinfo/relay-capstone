import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serveSite, type SiteServer } from './support/site-server.js';

// The landing page's live run demo in a real browser (REQ-392): played by keyboard under the
// page's strict CSP, with a transcript for every step.
const AXE = readFileSync(
  createRequire(fileURLToPath(new URL('../../apps/console/package.json', import.meta.url))).resolve(
    'axe-core/axe.min.js',
  ),
  'utf8',
);

let site: SiteServer | undefined;
let browser: Browser | undefined;

beforeAll(async () => {
  site = await serveSite();
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await site?.close();
});

const demoUrl = (id: string): string => new URL(`/demo/${id}.json`, site?.url).href;

const transcript = (page: Page): Promise<string[]> =>
  page.locator('[data-demo="transcript"] li').allInnerTexts();

async function open(
  reducedMotion: 'reduce' | 'no-preference',
  hash = '#demo-title',
): Promise<{
  page: Page;
  errors: string[];
  requests: string[];
}> {
  if (browser === undefined || site === undefined) throw new Error('not started');
  const page = await browser.newPage({ reducedMotion, viewport: { width: 1280, height: 900 } });
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));
  const requests: string[] = [];
  page.on('request', (req) => requests.push(req.url()));
  // A paused clock moves only when a test says so, so no beat can slip past a Restart press.
  await page.clock.install();
  await page.goto(`${site.url}${hash}`);
  await page.clock.pauseAt(Date.now() + 60_000);
  return { page, errors, requests };
}

// The player's beat length (apps/site/src/demo/demo.ts BEAT_MS).
const BEAT_MS = 1_400;

async function playUntil(page: Page, done: (lines: string[]) => boolean): Promise<void> {
  for (let beat = 0; beat < 40; beat += 1) {
    if (done(await transcript(page))) return;
    await page.clock.runFor(BEAT_MS);
  }
  throw new Error(`demo never reached the expected line: ${(await transcript(page)).join(' | ')}`);
}

const AT_REFUND = 'Step 5, issue_refund starts.';
const closed = (lines: string[]): boolean => /^Nothing was sent twice/.test(lines.at(-1) ?? '');

describe('live run demo (REQ-392)', () => {
  it('REQ-508: plays the refund by keyboard, restarts the worker mid-refund and says nothing was sent twice', async () => {
    const { page, errors, requests } = await open('no-preference');
    const loaded = requests.length;
    const play = page.getByRole('button', { name: 'Play' });
    await expect.poll(() => play.isVisible()).toBe(true);
    expect(await transcript(page)).toEqual([]);
    await play.focus();
    await page.keyboard.press('Enter');
    await playUntil(page, (lines) => lines.includes(AT_REFUND));
    const restart = page.getByRole('button', { name: 'Restart worker' });
    expect(await restart.getAttribute('aria-disabled')).toBe('false');
    await restart.focus();
    await page.keyboard.press('Enter');
    await playUntil(page, closed);
    const lines = await transcript(page);
    expect(lines).toContain(
      'Another worker claims the run and picks up at step 5, from the last checkpoint.',
    );
    expect(await page.locator('[data-node="issue_refund"]').getAttribute('data-state')).toBe(
      'done',
    );
    expect(await page.getByRole('log', { name: 'Transcript' }).count()).toBe(1);
    // Every animation the demo started ran once and stopped.
    const iterations = await page.evaluate(() =>
      document.getAnimations().map((a) => a.effect?.getComputedTiming().iterations ?? 0),
    );
    for (const n of iterations) expect(n).toBe(1);
    expect(errors).toEqual([]);
    // Playing fetched nothing more: the open tab's recording came with the page load.
    expect(requests.slice(loaded)).toEqual([]);
    expect(requests.filter((url) => url.includes('/demo/'))).toEqual([demoUrl('refund')]);
    expect(requests.every((url) => url.startsWith(site?.url ?? '-'))).toBe(true);
    await page.close();
  }, 60_000);

  it('REQ-508: axe finds no WCAG 2.2 AA issue with the demo mid-restart and finished', async () => {
    const { page } = await open('reduce');
    await page.getByRole('button', { name: 'Play' }).click();
    await playUntil(page, (lines) => lines.includes(AT_REFUND));
    await page.getByRole('button', { name: 'Restart worker' }).click();
    expect(await transcript(page)).toContain(
      'Another worker claims the run and picks up at step 5, from the last checkpoint.',
    );
    // axe waits on its own timers, so the clock runs while it checks and stops again after.
    const axe = async (): Promise<string[]> => {
      await page.evaluate(AXE);
      await page.clock.resume();
      const ids = await page.evaluate(async () => {
        if (window.axe === undefined) throw new Error('axe did not load');
        const result = await window.axe.run(document, {
          runOnly: {
            type: 'tag',
            values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'],
          },
        });
        return result.violations.map((v) => v.id);
      });
      await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1);
      return ids;
    };
    expect(await axe()).toEqual([]);
    await playUntil(page, closed);
    expect(await axe()).toEqual([]);
    await page.close();
  }, 60_000);

  it('REQ-508: under reduced motion the demo steps without animating', async () => {
    const { page, errors } = await open('reduce');
    await page.getByRole('button', { name: 'Play' }).click();
    await playUntil(page, (lines) => lines.length >= 2);
    const running = await page.evaluate(() =>
      // A button's hover colour fade is a CSS transition, not motion; the demo's own steps
      // would be script animations.
      document
        .getAnimations()
        .filter(
          (a) =>
            !(a instanceof CSSTransition) && a.effect?.getComputedTiming().activeDuration !== 0,
        ),
    );
    expect(running).toHaveLength(0);
    await page.getByRole('button', { name: 'Pause' }).click();
    expect(await page.locator('[data-demo="status"]').innerText()).toBe('Paused');
    expect(errors).toEqual([]);
    await page.close();
  }, 60_000);

  it('REQ-508: tabs switch by keyboard, load each recording once on open, and deep links work', async () => {
    const { page, errors, requests } = await open('no-preference');
    const refund = page.getByRole('tab', { name: 'Refund with no double charge' });
    await expect.poll(() => refund.isVisible()).toBe(true);
    await expect.poll(() => refund.getAttribute('aria-selected')).toBe('true');
    const demoCalls = () => requests.filter((url) => url.includes('/demo/'));
    expect(demoCalls()).toEqual([demoUrl('refund')]);
    await refund.focus();
    await page.keyboard.press('ArrowRight');
    const triage = page.getByRole('tab', { name: 'Support triage with injection defence' });
    await expect.poll(() => triage.getAttribute('aria-selected')).toBe('true');
    await expect
      .poll(() => page.getByRole('button', { name: 'Try an injection' }).isVisible())
      .toBe(true);
    expect(page.url()).toMatch(/#triage$/);
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => refund.getAttribute('aria-selected')).toBe('true');
    expect(demoCalls()).toEqual([demoUrl('refund'), demoUrl('triage')]);
    await page.getByRole('button', { name: 'Restart worker' }).waitFor();
    // Try an injection, reached by a link on the same page: the guard holds the ticket.
    await page.goto(new URL('/#triage', site?.url).href);
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1);
    await page.getByRole('button', { name: 'Try an injection' }).click();
    await playUntil(page, (lines) => lines.at(-1) === 'The run ends cancelled.');
    expect(await transcript(page)).toContain(
      'A person rejects it, so the model never sees the ticket.',
    );
    const deep = await open('no-preference', '#incident');
    await expect
      .poll(() =>
        deep.page.getByRole('tab', { name: 'Incident to rollback' }).getAttribute('aria-selected'),
      )
      .toBe('true');
    expect(deep.requests.filter((url) => url.includes('/demo/'))).toEqual([demoUrl('incident')]);
    expect(errors).toEqual([]);
    expect(deep.errors).toEqual([]);
    await page.close();
    await deep.page.close();
  }, 60_000);
});
