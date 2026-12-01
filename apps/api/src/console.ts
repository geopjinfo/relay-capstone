import { existsSync } from 'node:fs';
import { relative, sep } from 'node:path';
import fastifyStatic from '@fastify/static';
import type { FastifyError } from 'fastify';
import type { RelayFastify } from './app.js';
import { errorBody } from './controllers/http-result.js';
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

/** Production (`RELAY_SECURITY_HEADERS`) adds ASVS 5.0 3.4.3's `object-src 'none'` (REQ-276). */
export const CONSOLE_CSP_STRICT = `${CONSOLE_CSP}; object-src 'none'`;

/**
 * Serves the console build under `/console/` without auth: the files carry no data, and every
 * data call still needs the token (REQ-048). A missing build is one warning and a 404, never a
 * failed boot, so the api runs in dev and tests without it.
 */
export function registerConsole(
  app: RelayFastify,
  dir: string,
  log: Logger,
  csp: string = CONSOLE_CSP,
): void {
  if (!existsSync(dir)) {
    log.warn({ dir }, 'console build not found; /console/ will answer 404');
    return;
  }
  app.get('/console', { schema: { hide: true } }, (_req, reply) =>
    reply.header('content-security-policy', csp).redirect('/console/', 301),
  );
  void app.register((scope: RelayFastify, _opts, done) => {
    scope.addHook('onSend', (_req, reply, _payload, next) => {
      void reply.header('content-security-policy', csp);
      next();
    });
    // `send` refuses some paths (an encoded backslash, `//`) with a 403 or 400 error. That is a
    // client asking for a file that isn't there, not a server fault: answer the contract 404
    // instead of letting the root handler log an error and answer 500.
    scope.setErrorHandler((err: FastifyError, _req, reply) => {
      const status = err.statusCode ?? 500;
      if (status >= 400 && status < 500) {
        return reply
          .code(404)
          .send(errorBody({ code: 'not_found', message: 'No such console file' }));
      }
      throw err;
    });
    void scope.register(fastifyStatic, {
      root: dir,
      prefix: '/console/',
      // The console uses hash routes, so there is no SPA fallback: an unknown file is a 404.
      wildcard: true,
      index: ['index.html'],
      dotfiles: 'ignore',
      // Source maps hold the console's source; the build keeps them, the api doesn't serve them.
      allowedPath: (pathName) => !pathName.endsWith('.map'),
      // Vite fingerprints assets; index.html must be re-read on every deploy.
      cacheControl: false,
      setHeaders: (res, path) => {
        // Only Vite's fingerprinted assets are immutable; index.html and public/ files are not.
        void res.header(
          'cache-control',
          relative(dir, path).startsWith(`assets${sep}`)
            ? 'public, max-age=31536000, immutable'
            : 'no-cache',
        );
      },
      schemaHide: true,
    });
    done();
  });
}
