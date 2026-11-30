import type { FastifyRequest } from 'fastify';

// The body as received, for the routes that verify a signature over it (REQ-224). Kept beside the
// request, never on it, and dropped with it; only `/hooks/` requests are remembered.
const raw = new WeakMap<FastifyRequest, string>();

export function rememberRawBody(req: FastifyRequest, text: string): void {
  if (req.url.startsWith('/hooks/')) raw.set(req, text);
}

/** The body exactly as sent; empty when there was none or the route doesn't keep it. */
export function rawBodyOf(req: FastifyRequest): string {
  return raw.get(req) ?? '';
}
