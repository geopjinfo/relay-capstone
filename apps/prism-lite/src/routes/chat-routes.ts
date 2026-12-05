import { PassThrough } from 'node:stream';
import type {
  FastifyInstance,
  RawReplyDefaultExpression,
  RawRequestDefaultExpression,
  RawServerDefault,
} from 'fastify';
import type { Logger } from 'pino';
import type { ChatController } from '../controllers/chat-controller.js';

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

export function chatRoutes(app: PrismFastify, chat: ChatController): void {
  app.post('/v1/chat/completions', async (req, reply) => {
    const header = (name: string): string | undefined => {
      const v = req.headers[name];
      return typeof v === 'string' ? v : undefined;
    };
    const gone = new AbortController();
    // 'close' also fires after a normal end; only an unfinished response means the client left.
    reply.raw.on('close', () => {
      if (!reply.raw.writableFinished) gone.abort();
    });
    const out = await chat.completions({ body: req.body, header, signal: gone.signal });
    if (out.stream === undefined) return reply.code(out.status).headers(out.headers).send(out.body);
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
    }
    return reply;
  });
  app.get('/health', () => ({ status: 'ok' }));
}
