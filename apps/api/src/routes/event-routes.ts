import { z } from 'zod';
import { ErrorBody, EventsQuery } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import { errorBody } from '../controllers/http-result.js';
import { ERROR_STATUS } from '../controllers/error-map.js';
import type { EventController } from '../controllers/event-controller.js';
import { recheckOf } from './auth-prehandler.js';

const always = { 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };

/** A client this far behind is dropped rather than buffered without bound. */
const MAX_UNSENT_BYTES = 1_048_576;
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
  opts: { workspaceId: string },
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
            '`event: reset` means the gap was too long to replay: refetch state. `event: revoked` ' +
            'means the credential no longer allows this; the stream then ends. Comments keep ' +
            'the connection alive every 15 s.',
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
        if (!streams.hasRoom()) {
          return reply
            .code(ERROR_STATUS.rate_limited)
            .header('retry-after', '5')
            .send(errorBody({ code: 'rate_limited', message: 'Too many open event streams' }));
        }
        const recheck = recheckOf(req) ?? (() => Promise.resolve(false));
        reply.hijack();
        const res = reply.raw;
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          // Proxies such as nginx otherwise buffer the stream.
          'x-accel-buffering': 'no',
          connection: 'keep-alive',
        });
        res.write(`retry: ${String(RETRY_MS)}\n\n`);
        // The client can leave during replay, before open returns its closer.
        const link: { end: (() => void) | null; gone: boolean } = { end: null, gone: false };
        req.raw.on('close', () => {
          link.gone = true;
          link.end?.();
        });
        try {
          link.end = await streams.open({
            workspaceId: opts.workspaceId,
            from,
            ...(req.query.run_id === undefined ? {} : { runId: req.query.run_id }),
            ...(req.query.workflow_id === undefined ? {} : { workflowId: req.query.workflow_id }),
            recheck,
            sink: {
              write: (chunk) => {
                if (res.destroyed) return false;
                // Its own return is only backpressure; a slow reader is judged by what's unsent.
                res.write(chunk);
                return res.writableLength <= MAX_UNSENT_BYTES;
              },
              end: () => {
                if (!res.writableEnded) res.end();
              },
            },
          });
        } catch (err) {
          req.log.warn({ err }, 'event stream could not start');
          res.end();
          return;
        }
        if (link.end === null) res.end();
        else if (link.gone) link.end();
      },
    );
  };
}
