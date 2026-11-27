import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export const REQUEST_ID_HEADER = 'x-request-id';

// A caller's id is logged verbatim, so only a short token of safe characters is kept; anything
// else (control characters, JSON, a 4 KB header) gets a fresh id instead (REQ-050).
const ACCEPTED = /^[A-Za-z0-9._:-]{1,128}$/;

/** Fastify's genReqId: the caller's `x-request-id` when it's a plain token, else a UUID. */
export function requestIdFor(req: IncomingMessage): string {
  const header = req.headers[REQUEST_ID_HEADER];
  return typeof header === 'string' && ACCEPTED.test(header) ? header : randomUUID();
}
