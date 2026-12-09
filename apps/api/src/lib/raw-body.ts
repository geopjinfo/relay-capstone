import type { FastifyRequest } from 'fastify';

// The body as received, for the routes that verify a signature over it (REQ-224). Kept beside the
// request, never on it, and dropped with it; only `/hooks/` requests and Stripe's webhook are
// remembered.
const raw = new WeakMap<FastifyRequest, string>();

/** Stripe's billing webhook (REQ-771); its signature covers the exact bytes. */
export const STRIPE_WEBHOOK_PATH = '/billing/stripe/webhook';

export function rememberRawBody(req: FastifyRequest, text: string): void {
  // An inbound email post (REQ-468) is up to 10 MiB and signed by nothing, so it keeps no copy.
  if (
    (req.url.startsWith('/hooks/') && !isInboundEmailUrl(req.url)) ||
    req.url.split('?')[0] === STRIPE_WEBHOOK_PATH
  )
    raw.set(req, text);
}

/** A provider's inbound email post, `/hooks/{id}/email/{provider}` (REQ-468). */
export function isInboundEmailUrl(url: string): boolean {
  return /^\/hooks\/[^/?#]+\/email\/[a-z]+(?:[?#]|$)/.test(url);
}

/** The body exactly as sent; empty when there was none or the route doesn't keep it. */
export function rawBodyOf(req: FastifyRequest): string {
  return raw.get(req) ?? '';
}
