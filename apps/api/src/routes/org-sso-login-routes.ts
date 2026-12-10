import { ErrorBody, NoBody, OrgSsoStartQuery } from '@relay/contract';
import type { RelayFastify, RouteRegistrar } from '../app.js';
import type { OrgSsoLoginController } from '../controllers/org-sso-login-controller.js';
import { authTrailFor } from './audit-source.js';
import { sendResult } from './send-result.js';

const always = { 400: ErrorBody, 500: ErrorBody, 503: ErrorBody };
// As the OIDC callback's: a longer query is no provider's, and is refused as a failed sign-in.
const MAX_CALLBACK_QUERY = 4_096;

/**
 * Sign-in through an org's own provider (REQ-736 part two): `start` picks the org by the email's
 * domain and sends the browser to its provider, which comes back to `callback`. Plain GETs a
 * browser follows, with no session yet, like `/auth/oidc/*`.
 */
export function orgSsoLoginRoutes(controller: OrgSsoLoginController): RouteRegistrar {
  return (root) => {
    void root.register((app: RelayFastify, _opts, done) => {
      app.get(
        '/auth/sso/start',
        {
          schema: {
            tags: ['auth'],
            querystring: OrgSsoStartQuery,
            response: { 302: NoBody, ...always },
          },
        },
        async (req, reply) =>
          sendResult(reply, await controller.start(req.query.email, req.ip, req.log)),
      );
      app.get(
        '/auth/sso/callback',
        { schema: { tags: ['auth'], response: { 302: NoBody, ...always } } },
        async (req, reply) => {
          const q = req.url.indexOf('?');
          const query = q === -1 ? '' : req.url.slice(q + 1);
          return sendResult(
            reply,
            await controller.callback(
              query.length > MAX_CALLBACK_QUERY ? '' : query,
              req.headers.cookie,
              req.headers['user-agent'] ?? null,
              req.log,
              authTrailFor(req),
            ),
          );
        },
      );
      done();
    });
  };
}
