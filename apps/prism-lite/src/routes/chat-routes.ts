import type {
  FastifyInstance,
  RawReplyDefaultExpression,
  RawRequestDefaultExpression,
  RawServerDefault,
} from 'fastify';
import type { Logger } from 'pino';
import type { ChatController } from '../controllers/chat-controller.js';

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
    const out = await chat.completions({ body: req.body, header });
    return reply.code(out.status).headers(out.headers).send(out.body);
  });
  app.get('/health', () => ({ status: 'ok' }));
}
