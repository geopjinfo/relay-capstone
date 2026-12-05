import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pino } from 'pino';
import { format, resolveConfig } from 'prettier';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import type { DeskController } from '../../src/controllers/desk-controller.js';
import type { GuardController } from '../../src/controllers/guard-controller.js';
import type { KbController } from '../../src/controllers/kb-controller.js';
import type { PolicyController } from '../../src/controllers/policy-controller.js';
import type { TicketController } from '../../src/controllers/ticket-controller.js';
import type { ToolController } from '../../src/controllers/tool-controller.js';

const SNAPSHOT = new URL('../../openapi.json', import.meta.url);
const silent = pino({ level: 'silent' });
const apps: { close(): Promise<unknown> }[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

const denied = { status: 401 as const, body: { error: { code: 'unauthorized', message: 'no' } } };
const tickets: TicketController = {
  authorize: () => Promise.resolve(denied),
  list: () => Promise.resolve(denied),
  get: () => Promise.resolve(denied),
  context: () => Promise.resolve(denied),
};

const kb: KbController = {
  authorize: () => Promise.resolve(denied),
  search: () => Promise.resolve(denied),
};

const policy: PolicyController = {
  authorize: () => Promise.resolve(denied),
  window: () => Promise.resolve(denied),
  checkDraft: () => Promise.resolve(denied),
};

const desk: DeskController = {
  authorize: () => Promise.resolve(denied),
  storeDraft: () => Promise.resolve(denied),
  sendDraft: () => Promise.resolve(denied),
  escalate: () => Promise.resolve(denied),
};

const forbidden = {
  status: 403 as const,
  body: { error: { code: 'tool_forbidden', message: 'no' } },
};
const tools: ToolController = {
  authorize: () => forbidden,
  startRefundReview: () => Promise.resolve(forbidden),
};

const guard: GuardController = {
  authorize: () => Promise.resolve(denied),
  check: () => Promise.resolve(denied),
};

function app() {
  const a = buildApp({ logger: silent, version: '0.0.0', tickets, kb, policy, desk, tools, guard });
  apps.push(a);
  return a;
}

describe('trustdesk http shell', () => {
  it('REQ-540: answers /health', async () => {
    const res = await app().inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });

  it('REQ-540: an unknown route is a 404 in the one error shape', async () => {
    const res = await app().inject({ method: 'GET', url: '/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: { code: 'not_found', message: 'no such route' } });
  });

  it('REQ-540: serves its OpenAPI document, and the committed openapi.json matches it', async () => {
    const res = await app().inject({ method: 'GET', url: '/openapi.json' });
    expect(res.statusCode).toBe(200);
    const doc: unknown = res.json();
    expect(doc).toMatchObject({ openapi: '3.1.0', info: { title: 'TrustDesk API' } });
    const options = (await resolveConfig(fileURLToPath(SNAPSHOT), { editorconfig: true })) ?? {};
    // Formatted as `pnpm format` would, so the committed file passes the lint step.
    const generated = await format(JSON.stringify(doc), { ...options, parser: 'json' });
    if (process.env['UPDATE_OPENAPI'] === '1') {
      // Update mode would make this test always pass, so CI may never run it.
      expect(process.env['CI'], 'UPDATE_OPENAPI is for a local run only').toBeUndefined();
      writeFileSync(SNAPSHOT, generated);
    }
    expect(existsSync(SNAPSHOT), 'run UPDATE_OPENAPI=1 on this test').toBe(true);
    expect(generated, 'routes changed: regenerate apps/trustdesk/openapi.json').toBe(
      readFileSync(SNAPSHOT, 'utf8'),
    );
  });
});
