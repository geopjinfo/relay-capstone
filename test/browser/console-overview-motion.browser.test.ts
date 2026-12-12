import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SESSION_COOKIE } from '@relay/contract';
import { startApi, type ApiHarness } from '../../apps/api/test/support/api-harness.js';
import { adminSession } from './support/console-session.js';

// Overview motion in Chromium (REQ-357): a polled tile's flash hands its background back to the
// stylesheet when it ends, and the chart's entrance styles hold as the browser computes them,
// whatever the stylesheet's formatting.
const CONSOLE_DIST = fileURLToPath(new URL('../../apps/console/dist/', import.meta.url));
const TIMEOUT_MS = 120_000;

interface Probe {
  grow: string[];
  growFill: string[];
  origin: string[];
  growFrames: unknown[];
  fade: string[];
  fadeFrames: unknown[];
}

declare global {
  interface Window {
    /** Every inline background-color a tile was given, in order. */
    __tints?: string[];
  }
}

let harness: ApiHarness | undefined;
let browser: Browser | undefined;
let session = '';
let origin = '';

/** The overview with full motion, in the given system theme, signed in as a workspace admin. */
async function openOverview(colorScheme: 'dark' | 'light'): Promise<Page> {
  if (browser === undefined) throw new Error('browser not started');
  const context = await browser.newContext({ colorScheme, reducedMotion: 'no-preference' });
  await context.addCookies([
    {
      name: SESSION_COOKIE,
      value: session,
      url: origin.replace('http:', 'https:'),
      secure: true,
      httpOnly: true,
    },
  ]);
  const page = await context.newPage();
  await page.addInitScript(() => {
    window.localStorage.setItem('relay.appearance.motion', 'full');
    window.__tints = [];
    new MutationObserver((records) => {
      for (const r of records) {
        if (r.target instanceof HTMLElement && r.target.style.backgroundColor !== '')
          window.__tints?.push(r.target.style.backgroundColor);
      }
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ['style'] });
  });
  await page.goto(`${origin}/console/#/`);
  await page
    .getByRole('list', { name: 'Runs created in the last 24 hours, per hour' })
    .waitFor({ timeout: 15_000 });
  return page;
}

beforeAll(async () => {
  if (!existsSync(`${CONSOLE_DIST}index.html`)) {
    throw new Error(`no console build in ${CONSOLE_DIST}: run pnpm build first`);
  }
  harness = await startApi({
    consoleDir: CONSOLE_DIST,
    env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' },
  });
  await harness.seed();
  session = await adminSession(harness, 'overview-motion@example.com');
  const bound = await harness.app.listen({ host: '127.0.0.1', port: 0 });
  origin = `http://localhost:${new URL(bound).port}`;
  browser = await chromium.launch();
}, TIMEOUT_MS);

afterAll(async () => {
  await browser?.close();
  await harness?.close();
});

describe('overview motion in Chromium (REQ-357)', () => {
  it(
    'REQ-357: in dark theme a polled tile flashes, then its inline background is cleared and the stylesheet owns it again',
    async () => {
      if (harness === undefined) throw new Error('api not started');
      const page = await openOverview('dark');
      expect(
        await page.evaluate(() => document.documentElement.dataset.theme ?? 'system'),
      ).not.toBe('light');
      const runs = page.locator('dt', { hasText: /^Runs$/ }).locator('..');
      await expect.poll(() => runs.locator('dd').first().textContent()).toMatch(/\d/);
      const before = await runs.locator('dd').first().textContent();
      const own = await runs.evaluate((el) => getComputedStyle(el).backgroundColor);
      // A parked run with no jobs, so nothing else changes while the tile is watched.
      const added = await harness.tdb.pool.query(
        `INSERT INTO runs (id, workspace_id, workflow_id, workflow_version, definition_snapshot,
                           status, trigger_type, created_at, started_at)
         SELECT 'run_' || gen_random_uuid(), w.workspace_id, w.id, w.published_version,
                w.definition, 'waiting_approval', 'webhook', now(), now()
           FROM workflows w WHERE w.id = 'wf_expense_approval'`,
      );
      expect(added.rowCount).toBe(1);
      // Coming back to the tab refetches at once rather than on the 30 s poll.
      await page.evaluate(() => {
        window.dispatchEvent(new Event('visibilitychange'));
      });
      await expect
        .poll(() => runs.locator('dd').first().textContent(), { timeout: 45_000 })
        .not.toBe(before);
      // The flash ran: the tile was given an inline tint...
      await expect.poll(() => page.evaluate(() => window.__tints?.length ?? 0)).toBeGreaterThan(0);
      // ...and once it is over nothing is left inline, so the tile's own background shows.
      await expect
        .poll(() => runs.evaluate((el) => el.style.getPropertyValue('background-color')))
        .toBe('');
      expect(await runs.evaluate((el) => el.getAnimations().length)).toBe(0);
      expect(await runs.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(own);
      await page.context().close();
    },
    TIMEOUT_MS,
  );

  it(
    'REQ-357: as computed, bars grow from the baseline in four steps over 240 ms, a new range fades in over 160 ms, and reduced motion from the system or the setting stops both',
    async () => {
      const page = await openOverview('light');
      // A stand-in chart in the real page, so the built stylesheet is what is measured.
      const read = (): Promise<Probe> =>
        page.evaluate((): Probe => {
          document.getElementById('motion-probe')?.remove();
          const probe = document.createElement('div');
          probe.id = 'motion-probe';
          probe.innerHTML =
            '<figure class="chart-enter-grow"><svg width="40" height="40"><g><rect width="10" height="20"></rect></g></svg></figure>' +
            '<figure class="chart-enter-fade"></figure>';
          document.body.append(probe);
          const bar = probe.querySelector('g');
          const fade = probe.querySelector('.chart-enter-fade');
          if (bar === null || fade === null) throw new Error('probe not built');
          const g = getComputedStyle(bar);
          const f = getComputedStyle(fade);
          const frames = (el: Element, prop: string): unknown[] =>
            el
              .getAnimations()
              .flatMap((a) =>
                a.effect instanceof KeyframeEffect
                  ? a.effect.getKeyframes().map((k) => k[prop])
                  : [],
              );
          return {
            grow: [g.animationName, g.animationDuration, g.animationTimingFunction],
            growFill: [g.animationIterationCount, g.animationFillMode],
            origin: [g.transformBox, g.transformOrigin],
            growFrames: frames(bar, 'scale'),
            fade: [
              f.animationName,
              f.animationDuration,
              f.animationIterationCount,
              f.animationFillMode,
            ],
            fadeFrames: frames(fade, 'opacity'),
          };
        });
      const setting = (value: string | null): Promise<void> =>
        page.evaluate((v) => {
          if (v === null) document.documentElement.removeAttribute('data-motion');
          else document.documentElement.dataset.motion = v;
        }, value);

      const full = await read();
      expect(full.grow).toEqual(['chart-grow', '0.24s', 'steps(4)']);
      expect(full.growFill).toEqual(['1', 'both']);
      // Bottom centre of the 10 x 20 bar: it grows up from the baseline.
      expect(full.origin).toEqual(['fill-box', '5px 20px']);
      // Chromium writes the end frame's `scale: 1 1` in its short form.
      expect(full.growFrames).toEqual(['1 0', '1']);
      expect(full.fade).toEqual(['chart-fade', '0.16s', '1', 'both']);
      expect(full.fadeFrames).toEqual(['0', '1']);

      for (const [media, motion, plays] of [
        ['no-preference', 'reduced', false],
        ['reduce', null, false],
        ['reduce', 'system', false],
        ['reduce', 'full', true],
      ] as const) {
        await page.emulateMedia({ reducedMotion: media });
        await setting(motion);
        const got = await read();
        const label = `${media} data-motion=${motion ?? 'unset'}`;
        expect([got.grow[0], got.fade[0]], label).toEqual(
          plays ? ['chart-grow', 'chart-fade'] : ['none', 'none'],
        );
      }
      await page.context().close();
    },
    TIMEOUT_MS,
  );
});
