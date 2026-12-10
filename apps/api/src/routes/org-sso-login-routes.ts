import { ErrorBody, NoBody, OrgSsoStartQuery } from '@relay/contract';
import type { RelayFastify, RouteRegistrar } from '../app.js';
import type { OrgSsoLoginController } from '../controllers/org-sso-login-controller.js';
import { ORG_SAML_ACS_PATH } from '../lib/saml-client.js';
import { authTrailFor } from './audit-source.js';
import { sendResult } from './send-result.js';

const always = { 400: ErrorBody, 500: ErrorBody, 503: ErrorBody };
// As the OIDC callback's: a longer query is no provider's, and is refused as a failed sign-in.
const MAX_CALLBACK_QUERY = 4_096;
// As the install-wide ACS's (REQ-737 part one): room for large group lists.
const ACS_BODY_BYTES = 256 * 1_024;

/**
 * Sign-in through an org's own provider (REQ-736 part two): `start` picks the org by the email's
 * domain and sends the browser to its provider, which comes back to `callback`. Plain GETs a
 * browser follows, with no session yet, like `/auth/oidc/*`. An org with a SAML IdP (REQ-737
 * part two) comes back by the IdP's form POST to the ACS instead, outside the CSRF hook as the
 * install-wide ACS is: its defence is the flow cookie, the RelayState and the signed InResponseTo.
 */
export function orgSsoLoginRoutes(controller: OrgSsoLoginController): RouteRegistrar {
  return (root) => {
    void root.register((app: RelayFastify, _opts, done) => {
      app.addContentTypeParser(
        'application/x-www-form-urlencoded',
        { parseAs: 'string', bodyLimit: ACS_BODY_BYTES },
        (_req, body, parsed) => {
          parsed(null, typeof body === 'string' ? body : body.toString('utf8'));
        },
      );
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
      app.post(
        ORG_SAML_ACS_PATH,
        {
          bodyLimit: ACS_BODY_BYTES,
          schema: {
            tags: ['auth'],
            description:
              "An org's SAML IdP posting its Response (HTTP-POST binding): a form with " +
              'SAMLResponse and RelayState. Answers with a redirect to the console, or to its ' +
              'sign-in page with the reason.',
            response: { 302: NoBody, 413: ErrorBody, 415: ErrorBody, ...always },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.acs(
              typeof req.body === 'string' ? req.body : '',
              req.headers.cookie,
              req.headers['user-agent'] ?? null,
              req.log,
              authTrailFor(req),
            ),
          ),
      );
      done();
    });
  };
}
