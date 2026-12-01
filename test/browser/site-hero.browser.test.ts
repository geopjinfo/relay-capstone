import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serveSite, type SiteServer } from './support/site-server.js';

// The hero's Trace mark in a real browser (REQ-391): plotted once, then still; drawn at once
// under reduced motion.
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

async function traceState(reducedMotion: 'reduce' | 'no-preference', waitMs: number) {
  if (browser === undefined || site === undefined) throw new Error('not started');
  const page = await browser.newPage({ reducedMotion });
  await page.goto(site.url);
  await page.waitForTimeout(waitMs);
  const state = await page.locator('.trace path').evaluate((el) => ({
    offset: getComputedStyle(el).strokeDashoffset,
    running: el.getAnimations().filter((a) => a.playState === 'running').length,
    iterations: el.getAnimations().map((a) => a.effect?.getComputedTiming().iterations ?? 0),
  }));
  await page.close();
  return state;
}

describe('hero Trace mark (REQ-391)', () => {
  it('REQ-391: plots once and ends drawn and still', async () => {
    const early = await traceState('no-preference', 50);
    expect(early.iterations).toEqual([1]);
    expect(Number.parseFloat(early.offset)).toBeGreaterThan(0);
    const settled = await traceState('no-preference', 1600);
    expect(settled.running).toBe(0);
    expect(Number.parseFloat(settled.offset)).toBe(0);
  }, 60_000);

  it('REQ-391: under reduced motion the mark is simply drawn', async () => {
    const state = await traceState('reduce', 50);
    expect(state.iterations).toEqual([]);
    expect(Number.parseFloat(state.offset)).toBe(0);
  }, 60_000);
});
