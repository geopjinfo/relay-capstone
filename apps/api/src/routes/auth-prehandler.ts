import type { FastifyReply, FastifyRequest } from 'fastify';
import { errorBody } from '../controllers/http-result.js';
import { ERROR_STATUS } from '../controllers/error-map.js';
import { secretEquals } from '../lib/secret-compare.js';

const BEARER = /^Bearer[ ]+(\S+)[ ]*$/i;

/** The platform token check (REQ-025): one demo token for builder, operator and approver. */
export function createRequireToken(
  token: string,
): (req: FastifyRequest, reply: FastifyReply) => Promise<void> {
  return async (req, reply) => {
    const header = req.headers.authorization;
    const given = typeof header === 'string' ? BEARER.exec(header)?.[1] : undefined;
    if (given !== undefined && secretEquals(given, token)) return;
    await reply
      .code(ERROR_STATUS.unauthorized)
      .header('www-authenticate', 'Bearer')
      .send(errorBody({ code: 'unauthorized', message: 'Missing or invalid bearer token' }));
  };
}
