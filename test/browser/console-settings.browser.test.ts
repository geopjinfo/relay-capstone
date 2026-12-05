import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import {
  createAuditRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { hashSessionToken, mintSessionToken } from '../../apps/api/src/lib/session-token.js';
import { createUserAdminService } from '../../apps/api/src/services/user-admin-service.js';
import { AUTH, startApi } from '../../apps/api/test/support/api-harness.js';

it('REQ-252, REQ-432: login, the Admin nav, credentials and automation fit 320 px in light and dark', async () => {
  const h = await startApi({
    env: {
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_API_KEYS: 'true',
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: Buffer.alloc(32, 9).toString('base64'),
      RELAY_WEBHOOKS: 'true',
      RELAY_SCHEDULES: 'true',
    },
    consoleDir: fileURLToPath(new URL('../../apps/console/dist/', import.meta.url)),
  });
  try {
    await h.seed();
    const scheduled = await h.app.inject({
      method: 'POST',
      url: '/workflows',
      headers: AUTH,
      payload: {
        id: 'settings-nightly',
        name: 'Nightly settings workflow',
        trigger: { type: 'schedule', cron: '0 1 * * *', timezone: 'Europe/Paris' },
        entry: 'say',
        limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
        nodes: [
          {
            id: 'say',
            type: 'notify',
            params: { channel: 'chat', to: '#x', message: 'tick' },
            next: null,
          },
        ],
      },
    });
    expect(scheduled.statusCode, scheduled.body).toBe(201);
    const published = await h.app.inject({
      method: 'POST',
      url: '/workflows/settings-nightly/publish',
      headers: AUTH,
    });
    expect(published.statusCode, published.body).toBe(200);
    const bound = await h.app.listen({ host: '127.0.0.1', port: 0 });
    const origin = `http://localhost:${new URL(bound).port}`;
    const admin = await createUserAdminService({
      uow: createUnitOfWork(h.db, (ex) => ({
        users: createUserRepository(ex),
        audit: createAuditRepository(ex),
      })),
      hasher: {
        hash: () => Promise.reject(new Error('unused')),
        verify: () => Promise.resolve(false),
      },
    }).createSsoOnly({
      email: 'settings@example.com',
      displayName: 'Settings admin',
      orgId: DEFAULT_ORG_ID,
      orgRole: 'member',
      workspaceId: DEFAULT_WORKSPACE_ID,
      workspaceRole: 'admin',
    });
    if (!admin.ok) throw new Error(admin.error.message);
    const { token } = mintSessionToken();
    await createSessionRepository(h.db).create({
      id: `ses_${randomUUID()}`,
      tokenSha256: hashSessionToken(token),
      userId: admin.value.userId,
      method: 'oidc',
      expiresAt: new Date(Date.now() + 3_600_000),
      userAgent: null,
    });
    const browser = await chromium.launch();
    try {
      for (const colorScheme of ['light', 'dark'] as const) {
        const page = await browser.newPage({ viewport: { width: 320, height: 640 }, colorScheme });
        const fits = () =>
          page.evaluate(() =>
            [
              ...document.querySelectorAll('html, main, nav, [role="menu"], [role="alertdialog"]'),
            ].every((element) => element.scrollWidth <= element.clientWidth),
          );
        await page.goto(`${origin}/console/#/sign-in`);
        await page.getByRole('heading', { name: 'Sign in to Relay' }).waitFor();
        expect(await fits()).toBe(true);
        await page.context().addCookies([
          {
            name: '__Host-relay_session',
            value: token,
            url: origin.replace('http:', 'https:'),
            secure: true,
            httpOnly: true,
          },
        ]);
        await page.goto(`${origin}/console/#/settings/appearance`);
        await page.reload();
        await page.getByLabel('Theme').selectOption(colorScheme);
        expect(
          await page.locator('html').evaluate((html) => getComputedStyle(html).colorScheme),
        ).toBe(colorScheme);
        expect(await fits()).toBe(true);
        await page.getByRole('button', { name: 'Settings admin' }).click();
        await page.getByRole('menuitem', { name: 'Appearance' }).waitFor();
        const menu = await page.getByRole('menu').boundingBox();
        if (menu === null) throw new Error('Account menu is not visible');
        expect(menu.x).toBeGreaterThanOrEqual(0);
        expect(menu.x + menu.width).toBeLessThanOrEqual(320);
        await page.keyboard.press('Escape');
        await page.getByRole('link', { name: 'Settings', exact: true }).click();
        const admin = page.getByRole('navigation', { name: 'Admin' });
        for (const name of ['Members and roles', 'API keys']) {
          await admin.getByRole('link', { name, exact: true }).click();
          await page.getByRole('heading', { name, exact: true }).waitFor();
          expect(
            await admin.getByRole('link', { name, exact: true }).getAttribute('aria-current'),
          ).toBe('page');
          expect(await fits()).toBe(true);
        }
        await page.getByLabel('Key name').fill(`Browser ${colorScheme}`);
        await page.getByLabel('runs:read').check();
        await page.getByRole('button', { name: 'Create API key' }).click();
        const value = page
          .getByRole('code')
          .filter({ hasText: /^rly_(live|test)_[A-Za-z0-9]{36}$/ });
        await value.waitFor();
        expect(await fits()).toBe(true);
        await page.getByRole('button', { name: 'Done' }).click();
        await value.waitFor({ state: 'hidden' });
        for (const [name, ready] of [
          ['Secrets', 'Save secret version'],
          ['Inbound webhooks', 'Copy webhook URL'],
          ['Outbound webhooks', 'Create webhook'],
          ['Schedules', 'Pause schedule'],
        ] as const) {
          await admin.getByRole('link', { name, exact: true }).click();
          await page.getByRole('heading', { name, exact: true }).waitFor();
          await page.getByRole('button', { name: ready }).first().waitFor();
          expect(await fits()).toBe(true);
          if (name === 'Secrets') {
            const secretName = `DEPLOY_${colorScheme.toUpperCase()}`.padEnd(64, '_');
            await page.getByLabel('Secret name').fill(secretName);
            await page.getByLabel('Secret value').fill('write-only-browser-fixture');
            await page.getByRole('button', { name: ready }).click();
            await page.getByRole('button', { name: `Versions for ${secretName}` }).click();
            await page
              .getByRole('button', { name: `Revoke ${secretName} version 1` })
              .press('Enter');
          } else if (name === 'Outbound webhooks') {
            const form = page.getByRole('form', { name: 'Create webhook' });
            await form
              .getByLabel('Endpoint URL')
              .fill(`https://example.com/${colorScheme}/${'path'.repeat(100)}`);
            await form.getByLabel('run.failed').check();
            await form.getByRole('button', { name: ready }).click();
            await page.getByRole('heading', { name: 'Webhook created' }).waitFor();
            expect(await fits()).toBe(true);
            await page.getByRole('button', { name: 'Done' }).click();
            await page
              .getByRole('button', { name: 'Rotate signing secret' })
              .first()
              .press('Enter');
          } else if (name === 'Schedules') {
            await page.getByRole('button', { name: ready }).press('Enter');
          }
          if (name !== 'Inbound webhooks') {
            const dialog = page.getByRole('alertdialog');
            // A secret revoke asks for the name first, so it opens on that field (REQ-362).
            const first =
              name === 'Secrets'
                ? dialog.getByRole('textbox', { name: /^Type .+ to confirm$/ })
                : dialog.getByRole('button', { name: 'Cancel' });
            await first.waitFor();
            await expect
              .poll(() => first.evaluate((el) => document.activeElement === el))
              .toBe(true);
            expect(await fits()).toBe(true);
            await page.keyboard.press('Escape');
            await dialog.waitFor({ state: 'hidden' });
          }
        }
        await page.close();
      }
    } finally {
      await browser.close();
    }
  } finally {
    await h.close();
  }
}, 120_000);
