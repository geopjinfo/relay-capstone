import { ErrorBody, MyOrgs, SlugCheck, SlugCheckQuery } from '@relay/contract';
import type { RelayFastify, RouteRegistrar } from '../app.js';
import type { OrgController } from '../controllers/org-controller.js';
import { errorBody } from '../controllers/http-result.js';
import { ERROR_STATUS } from '../controllers/error-map.js';
import { sessionTokenFrom } from '../lib/session-token.js';
import type { SecurityEventSink } from '../observability/security-events.js';
import { csrfHeaderOk } from './auth-prehandler.js';
import { sendResult } from './send-result.js';

const reads = { 400: ErrorBody, 401: ErrorBody, 403: ErrorBody, 404: ErrorBody, 500: ErrorBody };

/**
 * The switcher's org routes (REQ-730, REQ-731): production only, both tenancy modes. They act
 * on the signed-in person and need no workspace header, so like the account routes they read
 * the session cookie in a plugin scope of their own whose hook makes every unsafe request carry
 * the CSRF header (REQ-217).
 */
export function orgRoutes(
  controller: OrgController,
  opts: { readonly events?: SecurityEventSink } = {},
): RouteRegistrar {
  return (root) => {
    void root.register((app: RelayFastify, _opts, done) => {
      app.addHook('onRequest', async (req, reply) => {
        if (csrfHeaderOk(req)) return;
        opts.events?.record(req, 'csrf_rejected', { reason: 'org_route' });
        await reply
          .code(ERROR_STATUS.forbidden)
          .send(
            errorBody({
              code: 'forbidden',
              message: 'This request needs the x-relay-csrf: 1 header',
            }),
          );
      });
      app.get(
        '/me/orgs',
        { schema: { tags: ['orgs'], response: { 200: MyOrgs, ...reads } } },
        async (req, reply) =>
          sendResult(reply, await controller.myOrgs(sessionTokenFrom(req.headers.cookie))),
      );
      app.get(
        '/slugs/check',
        {
          schema: {
            tags: ['orgs'],
            querystring: SlugCheckQuery,
            response: { 200: SlugCheck, ...reads },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.checkSlug(sessionTokenFrom(req.headers.cookie), req.query),
          ),
      );
      done();
    });
  };
}
