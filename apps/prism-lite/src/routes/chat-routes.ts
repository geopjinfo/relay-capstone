import { PassThrough } from 'node:stream';
import type {
  FastifyInstance,
  RawReplyDefaultExpression,
  RawRequestDefaultExpression,
  RawServerDefault,
} from 'fastify';
import type { Logger } from 'pino';
import type { ChatController } from '../controllers/chat-controller.js';
import { NO_TRACING, type GatewayTracer, type TraceAttributes } from '../domain/tracing.js';

/** Resolves once the chunk is buffered or drained, or at once when the client is gone. */
function writeOrDrain(out: PassThrough, chunk: string, gone: AbortSignal): Promise<void> {
  if (gone.aborted || out.destroyed) return Promise.resolve();
  if (out.write(chunk)) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      out.off('drain', done);
      gone.removeEventListener('abort', done);
      resolve();
    };
    out.once('drain', done);
    gone.addEventListener('abort', done, { once: true });
  });
}

export type PrismFastify = FastifyInstance<
  RawServerDefault,
  RawRequestDefaultExpression,
  RawReplyDefaultExpression,
  Logger
>;

/** What the reply's own headers say about the call, for the request span (REQ-425). */
function replyAttributes(
  status: number,
  headers: Readonly<Record<string, string>>,
): TraceAttributes {
  const named = (name: string, attribute: string): TraceAttributes => {
    const v = headers[name];
    return v === undefined ? {} : { [attribute]: v };
  };
  return {
    'http.response.status_code': status,
    ...named('x-prism-cache', 'prism.cache'),
    ...named('x-prism-fallback', 'prism.fallback'),
    ...named('x-prism-route-version', 'prism.route_version'),
    ...named('x-prism-route-reason', 'prism.route_reason'),
  };
}

export function chatRoutes(
  app: PrismFastify,
  chat: ChatController,
  tracer: GatewayTracer = NO_TRACING,
): void {
  // No response schema: the provider's OpenAI-shaped body passes through, and it may stream (D-2962).
  app.post('/v1/chat/completions', async (req, reply) => {
    const header = (name: string): string | undefined => {
      const v = req.headers[name];
      return typeof v === 'string' ? v : undefined;
    };
    // Only an id-shaped value goes on the span; anything else stays in the request log alone.
    const relayTrace = /^[A-Za-z0-9_-]{1,64}$/.exec(header('x-relay-trace-id') ?? '')?.[0];
    const traceparent = header('traceparent');
    return tracer.request(
      traceparent === undefined ? {} : { traceparent },
      relayTrace === undefined ? {} : { 'relay.trace_id': relayTrace },
      async (span) => {
        const gone = new AbortController();
        // 'close' also fires after a normal end; only an unfinished response means the client left.
        reply.raw.on('close', () => {
          if (!reply.raw.writableFinished) gone.abort();
        });
        const out = await chat.completions({ body: req.body, header, signal: gone.signal });
        // A 400 or 401 is refused before any provider call, and the body check runs before the
        // key check, so such a caller may hold no key at all: its span is never exported.
        if (out.status === 400 || out.status === 401) span.discard();
        span.annotate({
          ...replyAttributes(out.status, out.headers),
          // A caller that left before an answer isn't the gateway's or the provider's failure.
          ...(out.stream === undefined && gone.signal.aborted
            ? { 'prism.client_closed': true }
            : {}),
        });
        if (out.stream === undefined)
          return reply.code(out.status).headers(out.headers).send(out.body);
        const body = new PassThrough();
        // A write after the client left is dropped, never thrown: the stream settles on the abort.
        body.on('error', () => undefined);
        void reply
          .code(200)
          .headers({
            ...out.headers,
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            'x-accel-buffering': 'no',
          })
          .send(body);
        try {
          await out.stream.pipe({
            write: (chunk) => writeOrDrain(body, chunk, gone.signal),
            close: () => {
              body.destroy();
              reply.raw.destroy();
            },
          });
        } catch (err) {
          // The stream is already settled and logged; a 500 can't follow a 200 that went out.
          req.log.error({ err }, 'stream failed');
        } finally {
          body.end();
          if (gone.signal.aborted) span.annotate({ 'prism.client_closed': true });
        }
        return reply;
      },
    );
  });
  // No response schema: a fixed literal body with no shared wire schema (D-2962).
  app.get('/health', () => ({ status: 'ok' }));
}
