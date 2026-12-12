import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type Locator, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AuditEventList,
  SESSION_COOKIE,
  SettingsDocument,
  SettingsImportResult,
  WorkspaceMembers,
} from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../apps/api/test/support/api-harness.js';
import { adminSession, memberSession } from './support/console-session.js';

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
  // Part two's sections (REQ-447): keys, secrets, outbound webhooks and schedules.
  RELAY_API_KEYS: 'true',
  RELAY_SECRETS: 'true',
  RELAY_SECRETS_KEK: Buffer.alloc(32, 5).toString('base64'),
  RELAY_WEBHOOKS: 'true',
  RELAY_SCHEDULES: 'true',
};

/** The admin sections every profile has, with their headings, in the nav's order. */
const SECTIONS = [
  ['', 'Admin'],
  ['/members', 'Members and roles'],
  ['/security', 'Security'],
  ['/data', 'Data and retention'],
  ['/limits', 'Runtime limits'],
  ['/system', 'System'],
  ['/features', 'Features'],
] as const;

/** The sections the production flags above add; axe covers them as well. */
const FLAGGED_SECTIONS = [
  ['/api-keys', 'API keys'],
  ['/secrets', 'Secrets'],
  ['/inbound-webhooks', 'Inbound webhooks'],
  ['/outbound-webhooks', 'Outbound webhooks'],
  ['/schedules', 'Schedules'],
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
const ADMIN = 'admin-suite@example.com';
const MOVER = 'mover-suite@example.com';
const LEAVER = 'leaver-suite@example.com';
const SCHEDULED = 'suite-nightly';

type SectionTitle = (typeof SECTIONS)[number][1] | (typeof FLAGGED_SECTIONS)[number][1];

/**
 * What each section renders only once its own reads succeed (REQ-447). Waiting for "Loading..." to
 * go is not enough: a section that hasn't started loading has no skeleton yet either.
 */
const LOADED: Record<SectionTitle, (page: Page) => Locator> = {
  Admin: (page) => page.getByText('ws_default', { exact: true }),
  'Members and roles': (page) =>
    page
      .getByRole('region', { name: 'Workspace roster' })
      .getByRole('row')
      .filter({ hasText: ADMIN }),
  Security: (page) => page.getByRole('article', { name: 'Require TOTP for admins and owners' }),
  'Data and retention': (page) => page.getByLabel('Retention days'),
  'Runtime limits': (page) => page.getByRole('article', { name: 'Hooks per workflow' }),
  System: (page) => page.getByRole('list', { name: 'Checks' }),
  Features: (page) => page.getByRole('article', { name: 'RELAY_RETENTION' }),
  'API keys': (page) => page.getByRole('heading', { name: 'API keys list' }),
  Secrets: (page) => page.getByRole('heading', { name: 'Secrets list' }),
  'Inbound webhooks': (page) => page.getByRole('region', { name: 'Inbound', exact: true }),
  'Outbound webhooks': (page) => page.getByRole('region', { name: 'Outbound', exact: true }),
  Schedules: (page) => page.getByRole('button', { name: /^(Pause|Resume) schedule$/ }),
};

function prod(): Served {
  if (production === undefined) throw new Error('api not started');
  return production;
}

beforeAll(async () => {
  production = await serve(PRODUCTION);
  adminToken = await adminSession(prod().harness, ADMIN);
  editorToken = await memberSession(prod().harness, 'editor-suite@example.com', 'editor');
  await memberSession(prod().harness, MOVER, 'editor');
  await memberSession(prod().harness, LEAVER, 'editor');
  const created = await prod().harness.app.inject({
    method: 'POST',
    url: '/workflows',
    headers: AUTH,
    payload: {
      id: SCHEDULED,
      name: 'Suite nightly',
      trigger: { type: 'schedule', cron: '0 1 * * *', timezone: 'UTC' },
      entry: 'say',
      limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
      nodes: [
        {
          id: 'say',
          type: 'notify',
          params: { channel: 'chat', to: '#ops', message: 'tick' },
          next: null,
        },
      ],
    },
  });
  expect(created.statusCode, created.body).toBe(201);
  const published = await prod().harness.app.inject({
    method: 'POST',
    url: `/workflows/${SCHEDULED}/publish`,
    headers: AUTH,
  });
  expect(published.statusCode, published.body).toBe(200);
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
  viewport = { width: 1280, height: 1024 },
): Promise<Page> {
  if (browser === undefined) throw new Error('browser not started');
  const page = await browser.newPage({
    viewport,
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

/** The audit rows for one action (in one area, when given), newest first, read as the admin. */
async function auditRows(action: string, area?: string): Promise<AuditEventList['events']> {
  const res = await prod().harness.app.inject({
    method: 'GET',
    url: `/audit-events?action=${action}&limit=50${area === undefined ? '' : `&area=${area}`}`,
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

  it('REQ-447: an admin changes a member role and removes a member, each with one audit row', async () => {
    const listed = await prod().harness.app.inject({
      method: 'GET',
      url: '/workspace/members',
      cookies: { [SESSION_COOKIE]: adminToken },
    });
    expect(listed.statusCode, listed.body).toBe(200);
    const members = WorkspaceMembers.parse(listed.json()).members;
    const idOf = (email: string): string => {
      const id = members.find((m) => m.email === email)?.user_id;
      // Fail here, naming the member, rather than later on a target_id of undefined.
      if (id === undefined) throw new Error(`${email} is not in the workspace roster`);
      return id;
    };
    const moverId = idOf(MOVER);
    const leaverId = idOf(LEAVER);
    const page = await open(prod(), adminToken, '/settings/admin/members');
    try {
      await heading(page, 'Members and roles');
      const mover = page.getByRole('row').filter({ hasText: MOVER });
      await mover.getByLabel(`Role for ${MOVER}`).selectOption('admin');
      await mover.getByRole('button', { name: 'Save role' }).click();
      await page.getByText('Role saved.').waitFor();
      await mover.getByRole('cell', { name: 'admin', exact: true }).waitFor();

      const leaver = page.getByRole('row').filter({ hasText: LEAVER });
      await leaver.getByRole('button', { name: 'Remove' }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Confirm removal' }).click();
      await page.getByText('Member removed.').waitFor();
      await leaver.waitFor({ state: 'detached' });

      const roles = await auditRows('role_set', 'members');
      expect(roles).toHaveLength(1);
      expect(roles[0]).toMatchObject({
        target_type: 'user',
        target_id: moverId,
        outcome: 'success',
      });
      expect(roles[0]?.summary).toMatchObject({
        before: { role: 'editor' },
        after: { role: 'admin' },
      });
      const removed = await auditRows('member_removed', 'members');
      expect(removed).toHaveLength(1);
      expect(removed[0]).toMatchObject({
        target_type: 'user',
        target_id: leaverId,
        outcome: 'success',
      });
    } finally {
      await page.close();
    }
  }, 90_000);

  it('REQ-447: an admin creates an API key that works until it is revoked, each step one audit row', async () => {
    const page = await open(prod(), adminToken, '/settings/admin/api-keys');
    try {
      await heading(page, 'API keys');
      await page.getByLabel('Key name').fill('Suite key');
      await page.getByLabel('runs:read').check();
      await page.getByRole('button', { name: 'Create API key' }).click();
      const shown = page.getByRole('code').filter({ hasText: /^rly_(live|test)_[A-Za-z0-9]{36}$/ });
      await shown.waitFor();
      const key = (await shown.textContent()) ?? '';
      await page.getByRole('button', { name: 'Done' }).click();
      // Shown once: after Done the page holds no copy of it.
      await shown.waitFor({ state: 'detached' });
      expect(await page.content()).not.toContain(key);

      const runs = () =>
        prod().harness.app.inject({
          method: 'GET',
          url: '/runs',
          headers: { authorization: `Bearer ${key}` },
        });
      expect((await runs()).statusCode).toBe(200);

      await page.getByRole('button', { name: 'Revoke Suite key' }).click();
      const dialog = page.getByRole('alertdialog');
      // Revoking asks for the key's name first (REQ-362).
      await dialog.getByRole('textbox', { name: /^Type .+ to confirm$/ }).fill('Suite key');
      await dialog.getByRole('button', { name: 'Revoke' }).click();
      await page.getByRole('status').filter({ hasText: 'Revoked' }).waitFor();
      expect((await runs()).statusCode).toBe(401);

      const created = await auditRows('created', 'api_keys');
      const revoked = await auditRows('revoked', 'api_keys');
      expect(created).toHaveLength(1);
      expect(revoked).toHaveLength(1);
      expect(revoked[0]?.target_id).toBe(created[0]?.target_id);
      expect(created[0]).toMatchObject({
        target_type: 'api_key',
        summary: { after: { name: 'Suite key', scopes: ['runs:read'] } },
      });
      // The trail is readable by every admin, so a leaked key there would outlive the revoke.
      expect(JSON.stringify([...created, ...revoked])).not.toContain(key);
    } finally {
      await page.close();
    }
  }, 90_000);

  it('REQ-447: automation changes: a secret version, an outbound webhook and a schedule pause, each with one audit row', async () => {
    const page = await open(prod(), adminToken, '/settings/admin/secrets');
    const value = 'suite-write-only-value';
    try {
      await heading(page, 'Secrets');
      await page.getByLabel('Secret name').fill('SUITE_TOKEN');
      await page.getByLabel('Secret value').fill(value);
      await page.getByRole('button', { name: 'Save secret version' }).click();
      await page.getByRole('button', { name: 'Versions for SUITE_TOKEN' }).click();
      await page.getByRole('button', { name: 'Revoke SUITE_TOKEN version 1' }).click();
      const confirm = page.getByRole('alertdialog');
      await confirm.getByRole('textbox', { name: /^Type .+ to confirm$/ }).fill('SUITE_TOKEN');
      await confirm.getByRole('button', { name: 'Revoke' }).click();
      await page.getByText('Revoked', { exact: true }).first().waitFor();
      const added = await auditRows('version_added', 'secrets');
      const dropped = await auditRows('version_revoked', 'secrets');
      expect(added).toHaveLength(1);
      expect(dropped).toHaveLength(1);
      expect(added[0]).toMatchObject({ target_id: 'SUITE_TOKEN', outcome: 'success' });
      expect(dropped[0]).toMatchObject({ target_id: 'SUITE_TOKEN', outcome: 'success' });
      expect(JSON.stringify([...added, ...dropped])).not.toContain(value);

      const admin = page.getByRole('navigation', { name: 'Admin' });
      await admin.getByRole('link', { name: 'Outbound webhooks', exact: true }).click();
      await heading(page, 'Outbound webhooks');
      const form = page.getByRole('form', { name: 'Create webhook' });
      await form.getByLabel('Endpoint URL').fill('https://example.com/suite-hook');
      await form.getByLabel('run.failed').check();
      await form.getByRole('button', { name: 'Create webhook' }).click();
      await page.getByRole('heading', { name: 'Webhook created' }).waitFor();
      await page.getByRole('button', { name: 'Done' }).click();
      await page.getByText('https://example.com/suite-hook').first().waitFor();
      const endpoints = await auditRows('endpoint_created', 'webhooks');
      expect(endpoints).toHaveLength(1);
      expect(endpoints[0]).toMatchObject({ outcome: 'success' });

      await admin.getByRole('link', { name: 'Schedules', exact: true }).click();
      await heading(page, 'Schedules');
      await page.getByRole('button', { name: 'Pause schedule' }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Pause' }).click();
      await page.getByRole('button', { name: 'Resume schedule' }).waitFor();
      const paused = await auditRows('schedule_paused', 'workflows');
      expect(paused).toHaveLength(1);
      expect(paused[0]).toMatchObject({ target_id: SCHEDULED, outcome: 'success' });
      await page.getByRole('button', { name: 'Resume schedule' }).click();
      await page.getByRole('button', { name: 'Pause schedule' }).waitFor();
      const resumed = await auditRows('schedule_resumed', 'workflows');
      expect(resumed).toHaveLength(1);
      expect(resumed[0]).toMatchObject({ target_id: SCHEDULED, outcome: 'success' });
    } finally {
      await page.close();
    }
  }, 90_000);

  it('REQ-447, REQ-445: an exported settings document imported back undoes a console change in one audit row', async () => {
    const session = { cookies: { [SESSION_COOKIE]: adminToken } };
    const exported = await prod().harness.app.inject({
      method: 'GET',
      url: '/settings/export',
      ...session,
    });
    expect(exported.statusCode, exported.body).toBe(200);
    const document = SettingsDocument.parse(exported.json());
    const before = document.runtime['hook_workflow'];

    const page = await open(prod(), adminToken, '/settings/admin/limits');
    try {
      await heading(page, 'Runtime limits');
      const card = page.getByRole('article', { name: 'Hooks per workflow' });
      await card.getByLabel('New value').fill('77');
      await card.getByRole('button', { name: 'Save' }).click();
      await page.getByRole('status').filter({ hasText: 'Setting saved.' }).waitFor();
      await card.getByText('77', { exact: true }).waitFor();
      const changed = (await auditRows('setting_changed')).length;

      const importDoc = (body: Record<string, unknown>) =>
        prod().harness.app.inject({
          method: 'POST',
          url: '/settings/import',
          headers: { 'x-relay-csrf': '1' },
          ...session,
          payload: body,
        });
      const dry = await importDoc({ document, apply: false });
      expect(dry.statusCode, dry.body).toBe(200);
      const plan = SettingsImportResult.parse(dry.json());
      expect(plan.changes).toEqual([
        expect.objectContaining({ key: 'hook_workflow', before: 77, after: before }),
      ]);
      // A dry run writes nothing: the trail and the stored value are as the console left them.
      expect(await auditRows('setting_changed')).toHaveLength(changed);
      await page.reload();
      await heading(page, 'Runtime limits');
      await card.getByText('77', { exact: true }).waitFor();
      const applied = await importDoc({ document, apply: true, versions: plan.versions });
      expect(applied.statusCode, applied.body).toBe(200);

      await page.reload();
      await heading(page, 'Runtime limits');
      // Wait for the card's own read, so the check sees the stored value and not the loading state.
      await card.getByText(String(before ?? 600), { exact: true }).waitFor();
      expect(await card.getByText('77', { exact: true }).count()).toBe(0);
      const rows = await auditRows('setting_changed');
      expect(rows).toHaveLength(changed + 1);
      expect(rows[0]).toMatchObject({ target_id: 'hook_workflow', outcome: 'success' });
    } finally {
      await page.close();
    }
  }, 90_000);

  it.each(themes)(
    'REQ-447: axe reports zero WCAG 2.2 AA violations across the admin sections in %s',
    async (theme) => {
      const page = await open(prod(), adminToken, '/settings/admin', theme);
      try {
        const found: Record<string, string[]> = {};
        for (const [path, title] of [...SECTIONS, ...FLAGGED_SECTIONS]) {
          await page.goto(`${prod().origin}/console/#/settings/admin${path}`);
          await heading(page, title);
          // The section's own content first, then no skeleton left from a nested read.
          await LOADED[title](page).waitFor();
          await expect.poll(() => page.getByText('Loading...', { exact: true }).count()).toBe(0);
          await page.evaluate(() => document.fonts.ready);
          found[title] = await axeViolations(page);
        }
        expect(
          await page.locator('html').evaluate((html) => getComputedStyle(html).colorScheme),
        ).toBe(theme);
        expect(found).toEqual(
          Object.fromEntries([...SECTIONS, ...FLAGGED_SECTIONS].map(([, title]) => [title, []])),
        );
      } finally {
        await page.close();
      }
    },
    90_000,
  );

  it('REQ-257: at 1280 px the audit table keeps every column readable, with and without the detail open', async () => {
    const page = await open(prod(), adminToken, '/settings/audit');
    try {
      await heading(page, 'Audit log');
      const table = page.getByRole('table', { name: 'Audit events, newest first' });
      await table.getByRole('row').nth(1).waitFor();
      // The video re-cut caught Action and Target squeezed to one character a line.
      const widths = async () =>
        Object.fromEntries(
          await Promise.all(
            ['Time', 'Actor', 'Action', 'Target', 'Channel', 'Outcome'].map(async (name) => {
              const box = await table.getByRole('columnheader', { name }).boundingBox();
              return [name, Math.round(box?.width ?? 0)] as const;
            }),
          ),
        );
      const readable = async (when: string) => {
        const w = await widths();
        for (const [name, width] of Object.entries(w))
          expect(width, `${name} column ${when}`).toBeGreaterThanOrEqual(56);
        // The two columns that carry the words get room for them.
        expect(w['Action'], `Action column ${when}`).toBeGreaterThanOrEqual(120);
        expect(w['Target'], `Target column ${when}`).toBeGreaterThanOrEqual(120);
      };
      await readable('closed');
      // No header wraps: each is one 16 px label line plus its padding.
      const headers = await table
        .getByRole('columnheader')
        .evaluateAll((ths) => ths.map((th) => th.getBoundingClientRect().height));
      for (const h of headers) expect(h).toBeLessThanOrEqual(16 + 16 + 2);
      // Opening an event's detail must not squeeze the table either.
      await table.getByRole('row').nth(1).getByRole('link').first().click();
      await page.getByRole('heading', { level: 2 }).first().waitFor();
      await readable('with the detail open');
    } finally {
      await page.close();
    }
  }, 60_000);

  it('REQ-241: on a 390 px phone the header is one row and the nav one scrolling row, everyday sections first', async () => {
    const page = await open(prod(), adminToken, '/runs', 'light', { width: 390, height: 844 });
    try {
      await heading(page, 'Runs');
      await page.getByRole('button', { name: 'Live updates' }).waitFor();
      const banner = await page.getByRole('banner').boundingBox();
      expect(banner?.height ?? 0, 'header height').toBeLessThanOrEqual(56);
      const nav = page.getByRole('navigation', { name: 'Main' });
      const box = await nav.boundingBox();
      expect(box?.height ?? 0, 'nav height').toBeLessThanOrEqual(52);
      // The row scrolls inside itself; the page never scrolls sideways.
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        390,
      );
      // The four everyday sections are on screen without scrolling the row.
      for (const name of ['Overview', 'Workflows', 'Runs', 'Approvals']) {
        const link = await nav.getByRole('link', { name, exact: true }).boundingBox();
        expect(link, name).not.toBeNull();
        expect((link?.x ?? 0) + (link?.width ?? 0), name).toBeLessThanOrEqual(390);
      }
      // A link past the edge scrolls into view when it takes focus.
      const settings = nav.getByRole('link', { name: 'Settings', exact: true });
      await settings.focus();
      const shown = await settings.boundingBox();
      expect((shown?.x ?? 0) + (shown?.width ?? 0)).toBeLessThanOrEqual(390);
    } finally {
      await page.close();
    }
  }, 60_000);
});
