import { z } from 'zod';
import { ErrorBody, EventsQuery, RUN_EVENT_SESSION_HEADER } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import { runEventSessionId } from '../lib/session-token.js';
import { errorBody } from '../controllers/http-result.js';
import { ERROR_STATUS } from '../controllers/error-map.js';
import type { EventController, EventSink } from '../controllers/event-controller.js';
import { actorOf, recheckOf } from './auth-prehandler.js';

const always = { 401: ErrorBody, 403: ErrorBody, 500: ErrorBody };

/** What EventSource waits before reconnecting. */
const RETRY_MS = 3_000;

/**
 * `GET /events` (REQ-235 part two, D-337), production only with `RELAY_EVENT_STREAM`: run status
 * changes as server-sent events. Behind the platform check like any read, so a bearer token,
 * an API key with `runs:read` or the console's session cookie all work; EventSource sends the
 * cookie and fetch can send the header.
 */
export function eventRoutes(
  streams: EventController,
  opts: { defaultWorkspaceId: string },
): RouteRegistrar {
  return (app) => {
    // Before the server stops accepting: an open stream would otherwise hold the close forever.
    app.addHook('preClose', async () => {
      await streams.closeAll();
    });
    app.get(
      '/events',
      {
        schema: {
          tags: ['runs'],
          description:
            'Run status changes as text/event-stream. Each `event: run` carries an id; send it ' +
            'back as Last-Event-ID (or last_event_id) to resume with nothing missed or repeated. ' +
            '`event: reset` means the gap was too long, or the id is no longer known: refetch ' +
            'state. `event: revoked` means the credential no longer allows this; the stream then ' +
            'ends. Comments keep the connection alive every 15 s.',
          querystring: EventsQuery,
          response: {
            200: {
              description:
                'Server-sent events. `event: run` frames carry `id` and a JSON `data` shaped like ' +
                'RunEventMessage.',
              content: {
                'text/event-stream': {
                  schema: z.string().describe('Frames of id, event and data lines'),
                },
              },
            },
            400: ErrorBody,
            429: ErrorBody,
            503: ErrorBody,
            ...always,
          },
        },
      },
      async (req, reply) => {
        const header = req.headers['last-event-id'];
        const raw = typeof header === 'string' && header !== '' ? header : req.query.last_event_id;
        const from = raw === undefined ? null : streams.parseLastEventId(raw);
        if (raw !== undefined && from === null) {
          return reply
            .code(ERROR_STATUS.invalid_request)
            .send(
              errorBody({ code: 'invalid_request', message: 'Last-Event-ID is not an event id' }),
            );
        }
        const actor = actorOf(req);
        const session = req.headers[RUN_EVENT_SESSION_HEADER];
        if (
          session !== undefined &&
          (actor?.kind !== 'session' || session !== runEventSessionId(actor.sessionId))
        ) {
          return reply
            .code(ERROR_STATUS.unauthorized)
            .send(errorBody({ code: 'unauthorized', message: 'The event stream session ended' }));
        }
        const principal =
          actor === undefined || actor.kind === 'demo_token'
            ? 'demo_token'
            : actor.kind === 'api_key'
              ? `key:${actor.keyId}`
              : `session:${actor.sessionId}`;
        const workspaceId =
          actor === undefined || actor.kind === 'demo_token'
            ? opts.defaultWorkspaceId
            : actor.workspaceId;
        let started;
        try {
          started = await streams.start({
            workspaceId,
            principal,
            from,
            ...(req.query.run_id === undefined ? {} : { runId: req.query.run_id }),
            ...(req.query.workflow_id === undefined ? {} : { workflowId: req.query.workflow_id }),
            recheck: recheckOf(req) ?? (() => Promise.resolve(false)),
          });
        } catch (err) {
          req.log.warn({ err }, 'event stream could not start');
          return reply
            .code(ERROR_STATUS.database_unavailable)
            .header('retry-after', '5')
            .send(errorBody({ code: 'database_unavailable', message: 'Event stream unavailable' }));
        }
        if (!started.ok) {
          return reply
            .code(ERROR_STATUS.rate_limited)
            .header('retry-after', '5')
            .send(
              errorBody({
                code: 'rate_limited',
                message:
                  started.reason === 'caller_full'
                    ? 'Too many open event streams for this caller'
                    : 'Too many open event streams',
              }),
            );
        }
        const stream = started.stream;
        // Headers the request hooks set (security headers among them) survive the hijack.
        const carried: Record<string, string | number | string[]> = {};
        for (const [name, value] of Object.entries(reply.getHeaders())) {
          if (value !== undefined) carried[name] = value;
        }
        reply.hijack();
        const res = reply.raw;
        res.writeHead(200, {
          ...carried,
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          // Proxies such as nginx otherwise buffer the stream.
          'x-accel-buffering': 'no',
          connection: 'keep-alive',
        });
        res.on('close', () => {
          stream.close();
        });
        const sink: EventSink = {
          write: (chunk) => {
            if (res.destroyed || res.writableEnded) return false;
            res.write(chunk);
            return true;
          },
          unsent: () => res.writableLength,
          drained: () =>
            res.writableNeedDrain && !res.destroyed
              ? new Promise((resolve) => {
                  const done = (): void => {
                    res.off('drain', done);
                    res.off('close', done);
                    resolve();
                  };
                  res.on('drain', done);
                  res.on('close', done);
                })
              : Promise.resolve(),
          end: () => {
            if (!res.writableEnded) res.end();
          },
        };
        sink.write(`retry: ${String(RETRY_MS)}\n\n`);
        try {
          await stream.run(sink);
        } catch (err) {
          req.log.warn({ err }, 'event stream replay failed');
          sink.end();
        }
      },
    );
  };
}
