import type { Browser, Page } from 'playwright';
import { expect } from 'vitest';
import { SESSION_COOKIE } from '@relay/contract';

// Console pages driven like a person at a keyboard (REQ-332): signed in, watching for trusted
// pointers, CSP violations and errors, with helpers that move by Tab and read focus back.

declare global {
  interface Window {
    __pointers?: number;
    __cspViolations?: string[];
  }
}

export type Theme = 'light' | 'dark';

export interface ConsoleTarget {
  browser: Browser;
  origin: string;
  session: string;
}

export interface OpenOptions {
  theme?: Theme;
  motion?: 'reduce' | 'no-preference';
  /** The appearance view saved as a person would pick it (REQ-359); the role default otherwise. */
  view?: 'simple' | 'developer';
}

export interface Opened {
  page: Page;
  /** Page errors and CSP or other console errors seen since the page opened. */
  problems: string[];
}

export const desktop = { width: 1280, height: 1024 };

/** A console page signed in, watching for trusted pointers, CSP violations and errors. */
export async function openConsole(
  target: ConsoleTarget,
  hash: string,
  options: OpenOptions = {},
): Promise<Opened> {
  const page = await target.browser.newPage({ viewport: desktop });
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
  if (options.view !== undefined) {
    await page.addInitScript((view) => {
      window.localStorage.setItem('relay.appearance.view', view);
    }, options.view);
  }
  await page.emulateMedia({
    colorScheme: options.theme ?? 'light',
    reducedMotion: options.motion ?? 'no-preference',
  });
  await page.context().addCookies([
    {
      name: SESSION_COOKIE,
      value: target.session,
      url: target.origin.replace('http:', 'https:'),
      secure: true,
      httpOnly: true,
    },
  ]);
  await page.goto(`${target.origin}/console/${hash}`);
  await page.locator('h1').first().waitFor();
  // Motion is on unless asked otherwise: neither the system nor the in-app setting cuts it.
  expect(
    await page.evaluate(
      () =>
        document.documentElement.dataset.motion !== 'reduced' &&
        !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    ),
  ).toBe(options.motion !== 'reduce');
  if (options.view !== undefined) {
    expect(await page.evaluate(() => document.documentElement.dataset.view)).toBe(options.view);
  }
  return { page, problems };
}

/** The focused element as its accessibility snapshot line, such as `button "Publish…"`. */
export async function focused(page: Page): Promise<string> {
  const at = page.locator(':focus');
  if ((await at.count()) === 0) return '(nothing focused)';
  const snapshot = await at.ariaSnapshot({ timeout: 2_000 });
  const line = (snapshot.split('\n')[0] ?? '').replace(/^- /, '').replace(/:$/, '');
  // A line with a colon in a name comes YAML-quoted: `'radio "Webhook: …"'`.
  return /^'.*'$/.test(line) ? line.slice(1, -1).replaceAll("''", "'") : line;
}

// Paced like a person: Base UI's focus guards move focus on the next task, not synchronously.
export async function press(page: Page, key: string): Promise<void> {
  await page.keyboard.press(key);
  await page.waitForTimeout(40);
}

export async function tabTo(
  page: Page,
  want: RegExp,
  limit = 120,
  key: 'Tab' | 'Shift+Tab' = 'Tab',
): Promise<void> {
  const trail: string[] = [];
  for (let i = 0; i < limit; i++) {
    await press(page, key);
    const now = await focused(page);
    if (want.test(now)) return;
    trail.push(now);
  }
  throw new Error(`Tab never reached ${String(want)}; it went ${trail.join(' | ')}`);
}

export async function typeText(page: Page, text: string): Promise<void> {
  await page.keyboard.type(text, { delay: 10 });
}

export async function expectClean(opened: Opened): Promise<void> {
  const { page, problems } = opened;
  expect(
    await page.evaluate(() => window.__cspViolations ?? ['the CSP listener never ran']),
  ).toEqual([]);
  expect(problems).toEqual([]);
}

export async function expectKeyboardOnly(page: Page): Promise<void> {
  expect(await page.evaluate(() => window.__pointers ?? -1)).toBe(0);
}
