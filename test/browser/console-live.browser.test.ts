import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';
import { TriggerResponse } from '@relay/contract';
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

const CONSOLE_DIST = fileURLToPath(new URL('../../apps/console/dist/', import.meta.url));

it('REQ-253b: a signed-in run changes status via SSE with no interval polls', async () => {
  const h = await startApi({
    env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' },
    eventStream: { pollMs: 25 },
    consoleDir: CONSOLE_DIST,
  });
  try {
    await h.seed();
    const bound = await h.app.listen({ host: '127.0.0.1', port: 0 });
    const origin = `http://localhost:${new URL(bound).port}`;
    const viewer = await createUserAdminService({
      uow: createUnitOfWork(h.db, (ex) => ({
        users: createUserRepository(ex),
        audit: createAuditRepository(ex),
      })),
      hasher: {
        hash: () => Promise.reject(new Error('unused')),
        verify: () => Promise.resolve(false),
      },
    }).createSsoOnly({
      email: 'console-sse@example.com',
      displayName: null,
      orgId: DEFAULT_ORG_ID,
      orgRole: 'member',
      workspaceId: DEFAULT_WORKSPACE_ID,
      workspaceRole: 'viewer',
    });
    if (!viewer.ok) throw new Error(viewer.error.message);
    const { token } = mintSessionToken();
    await createSessionRepository(h.db).create({
      id: `ses_${randomUUID()}`,
      tokenSha256: hashSessionToken(token),
      userId: viewer.value.userId,
      method: 'oidc',
      expiresAt: new Date(Date.now() + 3_600_000),
      userAgent: null,
    });
    const started = await h.app.inject({
      method: 'POST',
      url: '/workflows/wf_slow_fulfillment/trigger',
      headers: { ...AUTH, 'content-type': 'application/json' },
      payload: { input: { order_id: 'ord_1' } },
    });
    expect(started.statusCode).toBe(202);
    const { run_id: runId } = TriggerResponse.parse(started.json());
    const path = `/runs/${runId}`;

    const browser = await chromium.launch();
    try {
      const context = await browser.newContext();
      await context.addCookies([
        {
          name: '__Host-relay_session',
          value: token,
          url: origin.replace('http:', 'https:'),
          secure: true,
          httpOnly: true,
        },
      ]);
      expect(await context.cookies()).toContainEqual(
        expect.objectContaining({
          name: '__Host-relay_session',
          domain: 'localhost',
          path: '/',
          secure: true,
        }),
      );
      const page = await context.newPage();
      const connected = page.waitForResponse((response) => response.url() === `${origin}/events`);
      await page.goto(`${origin}/console/#${path}`);
      expect((await connected).headers()['content-type']).toContain('text/event-stream');
      await page.getByRole('button', { name: 'Live updates' }).waitFor();
      await page.locator('.status-badge[data-status="queued"]').waitFor();

      // Let the batched reconciliation from attaching at the stream head finish.
      await page.waitForTimeout(500);
      let reads = 0;
      page.on('request', (request) => {
        if (new URL(request.url()).pathname === path) reads += 1;
      });
      // Longer than two of the old 2 s interval polls.
      await page.waitForTimeout(4_500);
      expect(reads).toBe(0);
      const stopped = await h.app.inject({
        method: 'POST',
        url: `${path}/cancel`,
        headers: { ...AUTH, 'content-type': 'application/json' },
      });
      expect(stopped.statusCode).toBe(200);
      await page.locator('.status-badge[data-status="cancelled"]').waitFor();
      expect(reads).toBe(1);
    } finally {
      await browser.close();
    }
  } finally {
    await h.close();
  }
}, 120_000);
