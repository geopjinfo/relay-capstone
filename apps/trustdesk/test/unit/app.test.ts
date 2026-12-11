import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { pino } from 'pino';
import { format, resolveConfig } from 'prettier';
import { afterEach, describe, expect, it } from 'vitest';
import { BODY_LIMIT_BYTES, buildApp } from '../../src/app.js';
import { SHELL_ERRORS, TRUSTDESK_ERRORS } from '../../src/domain/errors.js';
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

const denied = { status: 401, body: { error: { code: 'unauthorized', message: 'no' } } } as const;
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
  status: 403,
  body: { error: { code: 'tool_forbidden', message: 'no' } },
} as const;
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

  it('REQ-540: shell errors use codes from the closed list, each with its own status', async () => {
    const answers = [
      await app().inject({ method: 'GET', url: '/nope' }),
      await app().inject({
        method: 'POST',
        url: '/guard/check',
        headers: { 'content-type': 'application/json' },
        payload: 'x'.repeat(BODY_LIMIT_BYTES + 1),
      }),
    ];
    for (const res of answers) {
      const body: unknown = res.json();
      const code =
        typeof body === 'object' && body !== null && 'error' in body ? body.error : undefined;
      const known = Object.entries({ ...TRUSTDESK_ERRORS, ...SHELL_ERRORS }).find(
        ([k]) => typeof code === 'object' && code !== null && 'code' in code && code.code === k,
      );
      expect(known, res.body).toBeDefined();
      expect(res.statusCode).toBe(known?.[1]);
    }
  });

  it("REQ-540: Fastify's own 4xx answer a fixed message per status, never the parser's", async () => {
    // Signed in, so the body reaches the parser instead of stopping at the bearer check.
    const open = buildApp({
      logger: silent,
      version: '0.0.0',
      tickets,
      kb,
      policy,
      desk,
      tools,
      guard: { ...guard, authorize: () => Promise.resolve(undefined) },
    });
    apps.push(open);
    const badJson = await open.inject({
      method: 'POST',
      url: '/guard/check',
      headers: { 'content-type': 'application/json' },
      payload: '{"text": "sk-live-secret',
    });
    expect([badJson.statusCode, badJson.json()]).toEqual([
      400,
      { error: { code: 'invalid_request', message: 'the request is malformed or invalid' } },
    ]);
    const tooLarge = await open.inject({
      method: 'POST',
      url: '/guard/check',
      headers: { 'content-type': 'application/json' },
      payload: 'x'.repeat(BODY_LIMIT_BYTES + 1),
    });
    expect([tooLarge.statusCode, tooLarge.json()]).toEqual([
      413,
      { error: { code: 'request_too_large', message: 'the request body is too large' } },
    ]);
    const wrongType = await open.inject({
      method: 'POST',
      url: '/guard/check',
      headers: { 'content-type': 'application/xml' },
      payload: '<text>sk-live-secret</text>',
    });
    expect([wrongType.statusCode, wrongType.json()]).toEqual([
      415,
      { error: { code: 'invalid_request', message: 'the content type is not supported' } },
    ]);
    // A schema failure names the field, not its value, so its message is kept.
    const invalid = await open.inject({
      method: 'POST',
      url: '/guard/check',
      payload: { text: 7 },
    });
    expect(invalid.statusCode).toBe(400);
    const { message } = invalid.json<{ error: { message: string } }>().error;
    expect(message).not.toBe('the request is malformed or invalid');
    expect(message).toContain('text');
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
