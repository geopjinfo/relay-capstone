import type { FastifyReply } from 'fastify';
import type { HttpResult } from '../controllers/http-result.js';

/**
 * Sends a controller result. The response schema still checks the body against the status's
 * schema at serialization; this only drops the type provider's narrowing of `code()`, which
 * can't follow a status chosen at runtime from the error map.
 */
export function sendResult(reply: FastifyReply, res: HttpResult<unknown>): FastifyReply {
  if (res.headers !== undefined) void reply.headers(res.headers);
  return reply.code(res.status).send(res.body);
}
