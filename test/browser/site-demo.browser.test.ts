import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serveSite, type SiteServer } from './support/site-server.js';

// The landing page's live run demo in a real browser (REQ-392): played by keyboard under the
// page's strict CSP, with a transcript for every step.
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

async function open(reducedMotion: 'reduce' | 'no-preference'): Promise<{
  page: Page;
  errors: string[];
}> {
  if (browser === undefined || site === undefined) throw new Error('not started');
  const page = await browser.newPage({ reducedMotion, viewport: { width: 1280, height: 900 } });
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto(`${site.url}#demo-title`);
  return { page, errors };
}

const transcript = (page: Page): Promise<string[]> =>
  page.locator('[data-demo="transcript"] li').allInnerTexts();

describe('live run demo (REQ-392)', () => {
  it('REQ-392: plays by keyboard, restarts the worker at step 3 and says nothing was sent twice', async () => {
    const { page, errors } = await open('no-preference');
    const play = page.getByRole('button', { name: 'Play' });
    await expect.poll(() => play.isVisible()).toBe(true);
    expect(await transcript(page)).toEqual([]);
    await play.focus();
    await page.keyboard.press('Enter');
    await expect
      .poll(() => transcript(page), { timeout: 20_000 })
      .toContain('Step 3, approved_notice starts.');
    const restart = page.getByRole('button', { name: 'Restart worker' });
    await restart.focus();
    await page.keyboard.press('Enter');
    await expect
      .poll(async () => (await transcript(page)).at(-1) ?? '', { timeout: 20_000 })
      .toMatch(/^Nothing was sent twice/);
    const lines = await transcript(page);
    expect(lines).toContain(
      'Another worker claims the run and picks up at step 3, from the last checkpoint.',
    );
    expect(await page.locator('[data-node="approved_notice"]').getAttribute('data-state')).toBe(
      'done',
    );
    expect(await page.getByRole('log', { name: 'Transcript' }).count()).toBe(1);
    // Every animation the demo started ran once and stopped.
    const iterations = await page.evaluate(() =>
      document.getAnimations().map((a) => a.effect?.getComputedTiming().iterations ?? 0),
    );
    for (const n of iterations) expect(n).toBe(1);
    expect(errors).toEqual([]);
    await page.close();
  }, 60_000);

  it('REQ-392: under reduced motion the demo steps without animating', async () => {
    const { page, errors } = await open('reduce');
    await page.getByRole('button', { name: 'Play' }).click();
    await expect.poll(() => transcript(page), { timeout: 10_000 }).toHaveLength(2);
    const running = await page.evaluate(() =>
      document.getAnimations().filter((a) => a.effect?.getComputedTiming().activeDuration !== 0),
    );
    expect(running).toHaveLength(0);
    await page.getByRole('button', { name: 'Pause' }).click();
    expect(await page.locator('[data-demo="status"]').innerText()).toBe('Paused');
    expect(errors).toEqual([]);
    await page.close();
  }, 60_000);
});
