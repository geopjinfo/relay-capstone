import { existsSync } from 'node:fs';
import fastifyStatic from '@fastify/static';
import type { RelayFastify } from './app.js';
import type { Logger } from './observability/logger.js';

/**
 * The built console, at the same depth from `src/` and `dist/`. The api image copies
 * `apps/console/dist` to this path (SAD 5.9, option 1).
 */
export const CONSOLE_DIST = new URL('../../console/dist/', import.meta.url);

/**
 * The console's policy (REQ-083): everything from this origin, no framing, no `<base>`. The data
 * calls go to the same origin, so `connect-src 'self'` covers them.
 */
export const CONSOLE_CSP =
  "default-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'";

/**
 * Serves the console build under `/console/` without auth: the files carry no data, and every
 * data call still needs the token (REQ-048). A missing build is one warning and a 404, never a
 * failed boot, so the api runs in dev and tests without it.
 */
export function registerConsole(app: RelayFastify, dir: string, log: Logger): void {
  if (!existsSync(dir)) {
    log.warn({ dir }, 'console build not found; /console/ will answer 404');
    return;
  }
  app.get('/console', { schema: { hide: true } }, (_req, reply) =>
    reply.redirect('/console/', 301),
  );
  void app.register((scope: RelayFastify, _opts, done) => {
    scope.addHook('onSend', (_req, reply, _payload, next) => {
      void reply.header('content-security-policy', CONSOLE_CSP);
      next();
    });
    void scope.register(fastifyStatic, {
      root: dir,
      prefix: '/console/',
      // The console uses hash routes, so there is no SPA fallback: an unknown file is a 404.
      wildcard: true,
      index: ['index.html'],
      dotfiles: 'ignore',
      // Vite fingerprints assets; index.html must be re-read on every deploy.
      cacheControl: false,
      setHeaders: (res, path) => {
        void res.header(
          'cache-control',
          path.endsWith('index.html') ? 'no-cache' : 'public, max-age=31536000, immutable',
        );
      },
      schemaHide: true,
    });
    done();
  });
}
