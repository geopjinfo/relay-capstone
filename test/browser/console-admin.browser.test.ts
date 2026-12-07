import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditEventList, SESSION_COOKIE } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../apps/api/test/support/api-harness.js';
import { adminSession, memberSession } from './support/console-session.js';

// Config export and import (REQ-445) isn't built, so its round-trip waits for part two (D-1422).
const CONSOLE_DIR = fileURLToPath(new URL('../../apps/console/dist/', import.meta.url));
const consoleRequire = createRequire(new URL('../../apps/console/package.json', import.meta.url));
const axeSource = readFileSync(consoleRequire.resolve('axe-core/axe.min.js'), 'utf8');
const wcagTags = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa'];
const themes = ['light', 'dark'] as const;
type Theme = (typeof themes)[number];

const PRODUCTION = {
  RELAY_PROFILE: 'production',
  RELAY_LOCAL_LOGIN: 'true',
  RELAY_RETENTION: 'true',
};

/** Every admin section with its heading, in the nav's order. */
const SECTIONS = [
  ['', 'Admin'],
  ['/members', 'Members and roles'],
  ['/security', 'Security'],
  ['/data', 'Data and retention'],
  ['/limits', 'Runtime limits'],
  ['/system', 'System'],
  ['/features', 'Features'],
] as const;

interface Served {
  harness: ApiHarness;
  origin: string;
}

async function serve(env: Record<string, string>, seed = true): Promise<Served> {
  const harness = await startApi({ consoleDir: CONSOLE_DIR, env });
  try {
    if (seed) await harness.seed();
    const bound = await harness.app.listen({ host: '127.0.0.1', port: 0 });
    return { harness, origin: `http://localhost:${new URL(bound).port}` };
  } catch (cause) {
    await harness.close();
    throw cause;
  }
}

let browser: Browser | undefined;
let production: Served | undefined;
let adminToken = '';
let editorToken = '';

function prod(): Served {
  if (production === undefined) throw new Error('api not started');
  return production;
}

beforeAll(async () => {
  production = await serve(PRODUCTION);
  adminToken = await adminSession(prod().harness, 'admin-suite@example.com');
  editorToken = await memberSession(prod().harness, 'editor-suite@example.com', 'editor');
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  try {
    await browser?.close();
  } finally {
    await production?.harness.close();
  }
});

async function open(
  served: Served,
  token: string | null,
  hash: string,
  theme: Theme = 'light',
): Promise<Page> {
  if (browser === undefined) throw new Error('browser not started');
  const page = await browser.newPage({
    viewport: { width: 1280, height: 1024 },
    colorScheme: theme,
  });
  if (token !== null)
    await page.context().addCookies([
      {
        name: SESSION_COOKIE,
        value: token,
        url: served.origin.replace('http:', 'https:'),
        secure: true,
        httpOnly: true,
      },
    ]);
  // No view transition left running when a check reads the page.
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
  await page.goto(`${served.origin}/console/#${hash}`);
  return page;
}

async function heading(page: Page, name: string): Promise<void> {
  await page.getByRole('heading', { level: 1, name, exact: true }).waitFor();
}

/** The audit rows for one action, newest first, read as the admin. */
async function auditRows(action: string): Promise<AuditEventList['events']> {
  const res = await prod().harness.app.inject({
    method: 'GET',
    url: `/audit-events?action=${action}&limit=50`,
    cookies: { [SESSION_COOKIE]: adminToken },
  });
  expect(res.statusCode, res.body).toBe(200);
  return AuditEventList.parse(res.json()).events;
}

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

describe('admin area in a real browser (REQ-447)', () => {
  it('REQ-447: the setup wizard runs end to end and leaves the workspace set up', async () => {
    // Unseeded: the wizard offers itself only to a workspace with no workflows yet.
    const wizard = await serve({ ...PRODUCTION, RELAY_SETUP_WIZARD: 'true' }, false);
    try {
      const token = await memberSession(wizard.harness, 'wizard@example.com', 'owner');
      const page = await open(wizard, token, '/settings/admin');
      try {
        const name = page.getByRole('textbox', { name: 'Workspace name' });
        await name.fill('Operations');
        await page.getByRole('button', { name: 'Save and continue' }).click();
        await page.getByRole('button', { name: 'Confirm sign-in' }).click();
        await page.getByRole('heading', { name: 'Invite teammates' }).waitFor();
        // Invitations need OIDC sign-in, which this deployment doesn't run (REQ-435).
        await page.getByText('Teammate invitations require OIDC sign-in.').waitFor();
        await page.getByRole('button', { name: 'Continue' }).click();
        await page.getByRole('button', { name: 'Start with a blank workflow' }).click();
        await page.waitForURL(/#\/workflows\/[^/]+\/builder$/);
        const setup = await wizard.harness.app.inject({
          method: 'GET',
          url: '/workspace/setup',
          cookies: { [SESSION_COOKIE]: token },
        });
        expect(setup.statusCode, setup.body).toBe(200);
        const builderId = /#\/workflows\/([^/]+)\/builder$/.exec(page.url())?.[1];
        expect(setup.json()).toMatchObject({
          name: 'Operations',
          progress: { step: 'complete', workflow_id: builderId },
        });
        // A fresh load reads setup from the api again and opens the console, not the wizard.
        await page.goto(`${wizard.origin}/console/#/settings/admin`);
        const read = page.waitForResponse(
          (r) => r.url().endsWith('/workspace/setup') && r.status() === 200,
        );
        await page.reload();
        await read;
        await heading(page, 'Admin');
        // The name comes from the setup read, so the wizard has had its chance to take over.
        await page.getByText('Operations').waitFor();
        expect(await page.getByRole('heading', { name: 'Set up your workspace' }).count()).toBe(0);
      } finally {
        await page.close();
      }
    } finally {
      await wizard.harness.close();
    }
  }, 90_000);

  it('REQ-447: an admin changes retention, a limit and a security setting, each with one audit row', async () => {
    const page = await open(prod(), adminToken, '/settings/admin/data');
    try {
      await heading(page, 'Data and retention');
      await page.getByLabel('Keep finished runs indefinitely').uncheck();
      await page.getByLabel('Retention days').fill('45');
      await page.getByRole('button', { name: 'Save retention' }).click();
      await page.getByText('45 days').first().waitFor();
      const retention = await auditRows('retention_changed');
      expect(retention).toHaveLength(1);
      expect(retention[0]).toMatchObject({
        target_type: 'workspace',
        outcome: 'success',
        summary: { run_retention_days: { after: 45 } },
      });

      for (const [path, title, setting, value] of [
        ['/limits', 'Runtime limits', 'Requests per API key', '450'],
        ['/security', 'Security', 'Session idle timeout (minutes)', '45'],
      ] as const) {
        await page
          .getByRole('navigation', { name: 'Admin' })
          .getByRole('link', { name: title })
          .click();
        await page.waitForURL(new RegExp(`#/settings/admin${path}$`));
        await heading(page, title);
        const card = page.getByRole('article', { name: setting });
        await card.getByLabel('New value').fill(value);
        await card.getByRole('button', { name: 'Save' }).click();
        await page.getByRole('status').filter({ hasText: 'Setting saved.' }).waitFor();
        await card.getByText(value, { exact: true }).waitFor();
      }
      const settings = await auditRows('setting_changed');
      expect(settings.map((e) => e.target_id).sort()).toEqual(['api_key', 'session_idle_minutes']);
      const after: Record<string, unknown> = Object.fromEntries(
        settings.map((e): [string, unknown] => [e.target_id ?? '', e.summary]),
      );
      expect(after).toMatchObject({
        api_key: { value: { after: 450 } },
        session_idle_minutes: { value: { after: 45 } },
      });
      for (const row of settings)
        expect(row).toMatchObject({ target_type: 'setting', outcome: 'success' });
    } finally {
      await page.close();
    }
  }, 90_000);

  it('REQ-447: an editor sees every writable section refused, and the api refuses the change', async () => {
    const page = await open(prod(), editorToken, '/settings/admin');
    try {
      await heading(page, 'Admin');
      await page.getByText('Your workspace access is read-only here.').waitFor();
      const nav = page.getByRole('navigation', { name: 'Admin' });
      for (const hidden of ['API keys', 'Secrets', 'Outbound webhooks', 'Security'])
        expect(await nav.getByRole('link', { name: hidden, exact: true }).count()).toBe(0);
      for (const [path, title, refusal] of [
        ['/members', 'Members and roles', 'Only admins and owners can manage members.'],
        [
          '/data',
          'Data and retention',
          'Only admins and owners can view or manage run retention and erasure.',
        ],
        ['/limits', 'Runtime limits', 'Only admins and owners can view runtime settings.'],
        ['/security', 'Security', 'Only admins and owners can view security settings.'],
        ['/system', 'System', 'Only admins and owners can see system health.'],
      ] as const) {
        await page.goto(`${prod().origin}/console/#/settings/admin${path}`);
        await heading(page, title);
        await page.getByText(refusal).waitFor();
        expect(await page.locator('main form').count()).toBe(0);
      }
      const before = {
        settings: (await auditRows('setting_changed')).length,
        retention: (await auditRows('retention_changed')).length,
      };
      for (const [url, payload] of [
        ['/settings/runtime/api_key', { version: 1, value: 300 }],
        ['/settings/runtime/session_idle_minutes', { version: 1, value: 20 }],
        ['/settings/retention', { run_retention_days: 7 }],
      ] as const) {
        // With the CSRF header, so the 403 is the role check's, not the missing header's.
        const res = await prod().harness.app.inject({
          method: 'PUT',
          url,
          headers: { 'x-relay-csrf': '1' },
          cookies: { [SESSION_COOKIE]: editorToken },
          payload,
        });
        expect(res.statusCode, res.body).toBe(403);
        expect(res.body).toMatch(/The editor role does not allow/);
      }
      expect(await auditRows('setting_changed')).toHaveLength(before.settings);
      expect(await auditRows('retention_changed')).toHaveLength(before.retention);
    } finally {
      await page.close();
    }
  }, 90_000);

  it('REQ-447: the graded profile keeps the admin area read-only', async () => {
    // Graded refuses sign-in, so the token tab is its only console (REQ-443).
    const graded = await serve({});
    try {
      const flags = await graded.harness.app.inject({
        method: 'GET',
        url: '/ops/flags',
        headers: AUTH,
      });
      expect(flags.json()).toMatchObject({ profile: 'graded' });
      const page = await open(graded, null, '/workflows');
      try {
        await page.getByLabel('API token').fill(AUTH.authorization.replace(/^Bearer /, ''));
        await page.getByRole('button', { name: 'Continue' }).click();
        await page.getByLabel('API token').waitFor({ state: 'detached' });
        for (const [path] of SECTIONS) {
          // A reload per section, so each check reads that route's own render.
          await page.goto(`${graded.origin}/console/#/settings/admin${path}`);
          await page.reload();
          await page.getByText('Settings need a signed-in session.').waitFor();
          expect(await page.locator('main form, main input, main select').count()).toBe(0);
        }
        for (const [url, payload] of [
          ['/settings/runtime/api_key', { version: 1, value: 300 }],
          ['/settings/retention', { run_retention_days: 7 }],
        ] as const) {
          const res = await graded.harness.app.inject({
            method: 'PUT',
            url,
            headers: AUTH,
            payload,
          });
          expect(res.statusCode, res.body).toBe(404);
        }
      } finally {
        await page.close();
      }
    } finally {
      await graded.harness.close();
    }
  }, 90_000);

  it.each(themes)(
    'REQ-447: axe reports zero WCAG 2.2 AA violations across the admin sections in %s',
    async (theme) => {
      const page = await open(prod(), adminToken, '/settings/admin', theme);
      try {
        const found: Record<string, string[]> = {};
        for (const [path, title] of SECTIONS) {
          await page.goto(`${prod().origin}/console/#/settings/admin${path}`);
          await heading(page, title);
          // Each section's own reads settle before axe runs: no skeleton left on the page.
          await expect.poll(() => page.getByText('Loading...', { exact: true }).count()).toBe(0);
          await page.evaluate(() => document.fonts.ready);
          found[title] = await axeViolations(page);
        }
        expect(
          await page.locator('html').evaluate((html) => getComputedStyle(html).colorScheme),
        ).toBe(theme);
        expect(found).toEqual(Object.fromEntries(SECTIONS.map(([, title]) => [title, []])));
      } finally {
        await page.close();
      }
    },
    90_000,
  );
});
