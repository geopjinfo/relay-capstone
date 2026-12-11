import type { RelayFastify, RouteRegistrar } from '../app.js';
import type { sessionCookieRateLimit } from './rate-limit-hooks.js';

/**
 * Registers route groups in one encapsulated scope with `hook` on onRequest, so the hook applies
 * to them alone and their route files stay as they are. Nested in the public scope, so the docs
 * plugin's onRoute still sees every route.
 */
export function withSessionLimit(
  hook: ReturnType<typeof sessionCookieRateLimit>,
  registrars: readonly RouteRegistrar[],
): RouteRegistrar {
  return (app) => {
    void app.register((scope: RelayFastify, _opts, done) => {
      scope.addHook('onRequest', hook);
      for (const register of registrars) register(scope);
      done();
    });
  };
}

/**
 * As withSessionLimit for groups that add their routes straight onto the scope they are given:
 * the hook goes on each route as it is added, since a nested plugin would move those routes in
 * the production OpenAPI document. Routes added after this registrar returns are untouched.
 */
export function withSessionLimitOnRoutes(
  hook: ReturnType<typeof sessionCookieRateLimit>,
  registrars: readonly RouteRegistrar[],
): RouteRegistrar {
  return (app) => {
    let adding = true;
    app.addHook('onRoute', (route) => {
      if (adding) route.onRequest = [hook, ...[route.onRequest ?? []].flat()];
    });
    for (const register of registrars) register(app);
    adding = false;
  };
}
