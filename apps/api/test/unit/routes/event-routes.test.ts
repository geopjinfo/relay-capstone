import { pino } from 'pino';
import { afterEach, describe, expect, it } from 'vitest';
import { ErrorBody } from '@relay/contract';
import { buildApi, type RelayFastify } from '../../../src/app.js';
import { loadApiConfig } from '../../../src/config.js';
import type { EventController } from '../../../src/controllers/event-controller.js';
import { eventRoutes } from '../../../src/routes/event-routes.js';
import {
  frame,
  positionOf,
  type EventSink,
  type StartResult,
  type StreamRequest,
} from '../../../src/services/event-stream-service.js';

// REQ-235 part two: the route's answers before and after the hand-over, with a stub service.

const config = loadApiConfig({
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
  RELAY_DEMO_TOKEN: 't'.repeat(43),
});
const AUTH = { authorization: `Bearer ${'t'.repeat(43)}` };

let app: RelayFastify | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

function build(start: (req: StreamRequest) => Promise<StartResult>): {
  app: RelayFastify;
  seen: StreamRequest[];
  closed: () => number;
} {
  const seen: StreamRequest[] = [];
  let closes = 0;
  const controller: EventController = {
    parseLastEventId: positionOf,
    start: (req) => {
      seen.push(req);
      return start(req);
    },
    closeAll: () => {
      closes += 1;
      return Promise.resolve();
    },
  };
  app = buildApi(config, {
    logger: pino({ level: 'silent' }),
    platformRoutes: [eventRoutes(controller, { defaultWorkspaceId: 'ws_default' })],
    publicRoutes: [],
  });
  return { app, seen, closed: () => closes };
}

/** A stream that writes what `body` writes, then ends; or throws when `fail` is set. */
function stream(body: (sink: EventSink) => void, fail = false): StartResult {
  return {
    ok: true,
    stream: {
      run: (sink) => {
        body(sink);
        if (fail) return Promise.reject(new Error('replay failed'));
        sink.end();
        return Promise.resolve();
      },
      close: () => undefined,
    },
  };
}

describe('event routes', () => {
  it('REQ-253b: a session-bound stream request cannot use a bearer credential', async () => {
    const { app, seen } = build(() => Promise.resolve({ ok: false, reason: 'full' }));
    const res = await app.inject({
      method: 'GET',
      url: '/events',
      headers: { ...AUTH, 'x-relay-event-session': 'a'.repeat(64) },
    });
    expect(res.statusCode).toBe(401);
    expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('unauthorized');
    expect(seen).toEqual([]);
  });

  it('REQ-235: a database error at start answers 503 with retry-after', async () => {
    const { app } = build(() => Promise.reject(new Error('db down')));
    const res = await app.inject({ method: 'GET', url: '/events', headers: AUTH });
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('5');
    expect(ErrorBody.parse(JSON.parse(res.body)).error.code).toBe('database_unavailable');
  });

  it('REQ-235: a full process and a full caller both answer 429, each in its own words', async () => {
    let reason: 'full' | 'caller_full' = 'full';
    const { app } = build(() => Promise.resolve({ ok: false, reason }));
    const full = await app.inject({ method: 'GET', url: '/events', headers: AUTH });
    reason = 'caller_full';
    const mine = await app.inject({ method: 'GET', url: '/events', headers: AUTH });
    expect([full.statusCode, mine.statusCode]).toEqual([429, 429]);
    expect(ErrorBody.parse(JSON.parse(full.body)).error.message).toBe(
      'Too many open event streams',
    );
    expect(ErrorBody.parse(JSON.parse(mine.body)).error.message).toBe(
      'Too many open event streams for this caller',
    );
  });

  it('REQ-235: a bad id in the query is refused before a slot is taken', async () => {
    const { app, seen } = build(() => Promise.resolve({ ok: false, reason: 'full' }));
    const res = await app.inject({
      method: 'GET',
      url: '/events?last_event_id=nope',
      headers: AUTH,
    });
    expect(res.statusCode).toBe(400);
    expect(seen).toEqual([]);
  });

  it('REQ-235: an open stream sends retry first, then frames, as text/event-stream', async () => {
    const { app, seen, closed } = build(() =>
      Promise.resolve(
        stream((sink) => {
          sink.write(frame('reset', { reason: 'replay_limit' }));
          expect(sink.unsent()).toBeGreaterThanOrEqual(0);
        }),
      ),
    );
    const res = await app.inject({
      method: 'GET',
      url: '/events?run_id=run_1&workflow_id=wf_a',
      headers: { ...AUTH, 'last-event-id': '3-4' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/event-stream; charset=utf-8');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.startsWith('retry: 3000\n\n')).toBe(true);
    expect(res.body).toContain('event: reset');
    expect(seen[0]).toMatchObject({
      workspaceId: 'ws_default',
      principal: 'demo_token',
      from: { xactId: '3', eventId: '4' },
      runId: 'run_1',
      workflowId: 'wf_a',
    });
    // The demo token is never revoked.
    expect(await seen[0]?.recheck()).toBe(true);
    await app.close();
    expect(closed()).toBe(1);
  });

  it('REQ-235: a stream whose replay fails still ends the response', async () => {
    const { app } = build(() =>
      Promise.resolve(
        stream((sink) => {
          sink.write(': ping\n\n');
        }, true),
      ),
    );
    const res = await app.inject({ method: 'GET', url: '/events', headers: AUTH });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain(': ping');
  });
});
