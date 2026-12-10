import { z } from 'zod';
import { ErrorBody, NoBody } from '@relay/contract';
import type { RelayFastify, RouteRegistrar } from '../app.js';
import type { OidcController } from '../controllers/oidc-controller.js';
import { SAML_ACS_PATH, SAML_METADATA_PATH } from '../config.js';
import { authTrailFor } from './audit-source.js';
import { sendResult } from './send-result.js';

const always = { 400: ErrorBody, 500: ErrorBody, 503: ErrorBody };
// A signed Response with a few attributes is a few kB; 256 KiB leaves room for large group lists.
const ACS_BODY_BYTES = 256 * 1_024;

/**
 * SAML sign-in (REQ-737 part one), install-wide: `start` sends the browser to the IdP with an
 * AuthnRequest, the IdP posts its Response to the ACS, and `metadata` describes Relay as a service
 * provider for the IdP's admin. Public routes in their own plugin scope, outside the CSRF hook:
 * the IdP's post is cross-site by design, and its defence is the flow cookie, the RelayState and
 * the assertion's signed InResponseTo (D-2218).
 */
export function samlRoutes(controller: OidcController, metadata: () => string): RouteRegistrar {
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
        '/auth/saml/start',
        { schema: { tags: ['auth'], response: { 302: NoBody, ...always } } },
        async (req, reply) => sendResult(reply, await controller.start(req.log)),
      );
      app.post(
        SAML_ACS_PATH,
        {
          bodyLimit: ACS_BODY_BYTES,
          schema: {
            tags: ['auth'],
            description:
              "The IdP's HTTP-POST binding: a form with SAMLResponse and RelayState. Answers " +
              'with a redirect to the console, or to its sign-in page with the reason.',
            response: { 302: NoBody, 413: ErrorBody, 415: ErrorBody, ...always },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.callback(
              typeof req.body === 'string' ? req.body : '',
              req.headers.cookie,
              req.headers['user-agent'] ?? null,
              req.log,
              authTrailFor(req),
            ),
          ),
      );
      app.get(
        SAML_METADATA_PATH,
        {
          schema: {
            tags: ['auth'],
            description: "Relay's SAML service provider metadata, for the IdP's admin.",
            response: { 200: z.string().describe('SAML metadata (application/samlmetadata+xml)') },
          },
        },
        async (_req, reply) => {
          void reply.serializer((payload: unknown) => String(payload));
          return reply
            .code(200)
            .header('content-type', 'application/samlmetadata+xml; charset=utf-8')
            .send(metadata());
        },
      );
      done();
    });
  };
}
