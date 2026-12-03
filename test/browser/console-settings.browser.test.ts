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
import { startApi } from '../../apps/api/test/support/api-harness.js';

it('REQ-252: login, account settings and key creation fit 320 px in light and dark', async () => {
  const h = await startApi({
    env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true', RELAY_API_KEYS: 'true' },
    consoleDir: fileURLToPath(new URL('../../apps/console/dist/', import.meta.url)),
  });
  try {
    await h.seed();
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
            [...document.querySelectorAll('html, main, [role="menu"]')].every(
              (element) => element.scrollWidth <= element.clientWidth,
            ),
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
        for (const name of ['Members and roles', 'API keys']) {
          await page.getByRole('button', { name: 'Settings admin' }).click();
          await page.getByRole('menuitem', { name }).waitFor();
          const menu = await page.getByRole('menu').boundingBox();
          if (menu === null) throw new Error('Account menu is not visible');
          expect(menu.x).toBeGreaterThanOrEqual(0);
          expect(menu.x + menu.width).toBeLessThanOrEqual(320);
          expect(await fits()).toBe(true);
          await page.getByRole('menuitem', { name }).click();
          await page.getByRole('heading', { name, exact: true }).waitFor();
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
        await page.close();
      }
    } finally {
      await browser.close();
    }
  } finally {
    await h.close();
  }
}, 120_000);
