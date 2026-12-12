import type { ConsoleAssets } from '../console-assets.js';
import type { PrismFastify } from './chat-routes.js';

/** Registered with the admin routes only (REQ-531): the page is useless without the token. */
export function consoleRoutes(app: PrismFastify, assets: ConsoleAssets): void {
  const files = [
    ['/console', 'text/html; charset=utf-8', assets.html],
    ['/console/app.js', 'text/javascript; charset=utf-8', assets.script],
  ] as const;
  for (const [path, type, body] of files) {
    // No response schema: static HTML and assets, not JSON (D-2962).
    app.get(path, (_req, reply) =>
      reply
        .header('content-type', type)
        .header('content-security-policy', assets.csp)
        .header('x-content-type-options', 'nosniff')
        .header('referrer-policy', 'no-referrer')
        .header('cache-control', 'no-store')
        .send(body),
    );
  }
}
