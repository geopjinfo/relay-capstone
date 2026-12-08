import type { ClientErrorReport } from '@relay/contract';
import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApi, type RelayFastify } from '../../../src/app.js';
import { loadApiConfig } from '../../../src/config.js';
import { createClientErrorController } from '../../../src/controllers/ops-controller.js';
import { CLIENT_ERROR_BODY_BYTES } from '../../../src/routes/body-limits.js';
import { opsClientErrorRoutes } from '../../../src/routes/ops-routes.js';
import {
  CLIENT_ERRORS_PER_MINUTE,
  createClientErrorService,
  type ErrorSink,
} from '../../../src/services/client-error-service.js';

const config = loadApiConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
  RELAY_DEMO_TOKEN: 't'.repeat(43),
});
const AUTH = { authorization: `Bearer ${'t'.repeat(43)}` };
const FRAME = '    at render (https://relay.example/console/assets/index-abc.js:1:2)';

let app: RelayFastify | undefined;
afterEach(async () => {
  await app?.close();
});

function build(sink: ErrorSink | null): RelayFastify {
  app = buildApi(config, {
    logger: pino({ level: 'silent' }),
    platformRoutes: [
      opsClientErrorRoutes(createClientErrorController(createClientErrorService(sink))),
    ],
    publicRoutes: [],
  });
  return app;
}

function recorder() {
  const got: { err: Error; message: string; fields: Readonly<Record<string, unknown>> }[] = [];
  const sink: ErrorSink = {
    capture: (err, report) => {
      got.push({ err, message: report.message, fields: report.fields });
    },
  };
  return { got, sink };
}

describe('console errors to Sentry (REQ-474)', () => {
  it('REQ-474: a console error is forwarded with its type, V8 frames and the request id, and answers 204', async () => {
    const { got, sink } = recorder();
    const res = await build(sink).inject({
      method: 'POST',
      url: '/ops/client-errors',
      headers: { ...AUTH, 'x-request-id': 'req-42' },
      payload: { source: 'page', name: 'TypeError', frames: [FRAME, 'not a frame: secret'] },
    });
    expect(res.statusCode).toBe(204);
    expect(got).toHaveLength(1);
    expect(got[0]?.message).toBe('console page failed to render');
    expect(got[0]?.fields).toEqual({
      service: 'relay-console',
      component: 'page',
      request_id: 'req-42',
    });
    expect(got[0]?.err.name).toBe('TypeError');
    expect(got[0]?.err.stack).toBe(`TypeError: [Redacted]\n${FRAME}`);
    expect(got[0]?.err.stack).not.toContain('secret');
  });

  it('REQ-474: with error reporting off it still answers 204 and sends nothing', async () => {
    const res = await build(null).inject({
      method: 'POST',
      url: '/ops/client-errors',
      headers: AUTH,
      payload: { source: 'rejection', name: 'Error', frames: [] },
    });
    expect(res.statusCode).toBe(204);
  });

  it('REQ-474: refuses a body with a message, a bad name, too many frames, or no auth', async () => {
    const api = build(recorder().sink);
    const post = (payload: unknown, headers: Record<string, string> = AUTH) =>
      api.inject({
        method: 'POST',
        url: '/ops/client-errors',
        headers,
        payload: JSON.stringify(payload),
      });
    const ok = { source: 'section', name: 'Error', frames: [] };
    expect(
      (await post({ ...ok, message: 'card 4242' }, { ...AUTH, 'content-type': 'application/json' }))
        .statusCode,
    ).toBe(400);
    expect(
      (
        await post(
          { ...ok, name: 'Error: card 4242' },
          { ...AUTH, 'content-type': 'application/json' },
        )
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await post(
          { ...ok, frames: Array.from({ length: 51 }, () => FRAME) },
          { ...AUTH, 'content-type': 'application/json' },
        )
      ).statusCode,
    ).toBe(400);
    expect((await post(ok, { 'content-type': 'application/json' })).statusCode).toBe(401);
    const huge = { ...ok, frames: [FRAME], pad: 'x'.repeat(CLIENT_ERROR_BODY_BYTES) };
    expect((await post(huge, { ...AUTH, 'content-type': 'application/json' })).statusCode).toBe(
      413,
    );
  });

  it('REQ-474: console reports have their own budget of 10 a minute per process, apart from the api', () => {
    const { got, sink } = recorder();
    let clock = 0;
    const service = createClientErrorService(sink, { now: () => clock });
    const one: ClientErrorReport = { source: 'page', name: 'Error', frames: [] };
    for (let i = 0; i < 25; i += 1) service.report(one, `r${String(i)}`);
    expect(got).toHaveLength(CLIENT_ERRORS_PER_MINUTE);
    clock += 59_999;
    service.report(one, 'late');
    expect(got).toHaveLength(CLIENT_ERRORS_PER_MINUTE);
    clock += 1;
    service.report(one, 'next');
    expect(got).toHaveLength(CLIENT_ERRORS_PER_MINUTE + 1);
  });
});
