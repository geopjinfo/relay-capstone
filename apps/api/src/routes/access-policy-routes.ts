import { z } from 'zod';
import { AccessPolicy, AccessPolicyWrite, ErrorBody } from '@relay/contract';
import type { RelayFastify, RouteRegistrar } from '../app.js';
import type { AccessPolicyController } from '../controllers/access-policy-controller.js';
import { errorBody } from '../controllers/http-result.js';
import { ERROR_STATUS } from '../controllers/error-map.js';
import { sessionTokenFrom } from '../lib/session-token.js';
import type { SecurityEventSink } from '../observability/security-events.js';
import { auditSourceFor } from './audit-source.js';
import { csrfHeaderOk } from './auth-prehandler.js';
import { SMALL_BODY_BYTES } from './body-limits.js';
import { sendResult } from './send-result.js';

const reads = { 400: ErrorBody, 401: ErrorBody, 403: ErrorBody, 404: ErrorBody, 500: ErrorBody };
const writes = { ...reads, 413: ErrorBody, 415: ErrorBody, 429: ErrorBody, 503: ErrorBody };
const OrgParams = z.strictObject({ slug: z.string().min(1).max(100) });

/**
 * Single mode's who-may-join policy (REQ-729): platform routes, so the settings permission and
 * the audit source come from the request's actor like the other `/settings/*` routes.
 */
export function installAccessRoutes(controller: AccessPolicyController): RouteRegistrar {
  return (app) => {
    app.get(
      '/settings/access',
      {
        schema: {
          tags: ['settings'],
          description: 'Who may join this install, and the install-wide sign-in beside it.',
          response: { 200: AccessPolicy, ...reads },
        },
      },
      async (_req, reply) => sendResult(reply, await controller.install()),
    );
    app.put(
      '/settings/access',
      {
        bodyLimit: SMALL_BODY_BYTES,
        schema: {
          tags: ['settings'],
          description: 'Sets who may join this install. Refused while the environment sets it.',
          body: AccessPolicyWrite,
          response: { 200: AccessPolicy, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.setInstall(req.body, auditSourceFor(req))),
    );
  };
}

/**
 * An org's who-may-join policy in multi mode (REQ-729): like the other org routes they read the
 * session cookie in their own plugin scope and need the CSRF header on every request.
 */
export function orgAccessRoutes(
  controller: AccessPolicyController,
  opts: { readonly events?: SecurityEventSink } = {},
): RouteRegistrar {
  return (root) => {
    void root.register((app: RelayFastify, _opts, done) => {
      app.addHook('onRequest', async (req, reply) => {
        if (csrfHeaderOk(req)) return;
        opts.events?.record(req, 'csrf_rejected', { reason: 'org_route' });
        await reply.code(ERROR_STATUS.forbidden).send(
          errorBody({
            code: 'forbidden',
            message: 'This request needs the x-relay-csrf: 1 header',
          }),
        );
      });
      const token = (cookie: string | undefined): string | null => sessionTokenFrom(cookie);
      app.get(
        '/orgs/:slug/access',
        {
          schema: { tags: ['orgs'], params: OrgParams, response: { 200: AccessPolicy, ...reads } },
        },
        async (req, reply) =>
          sendResult(reply, await controller.org(token(req.headers.cookie), req.params.slug)),
      );
      app.put(
        '/orgs/:slug/access',
        {
          bodyLimit: SMALL_BODY_BYTES,
          schema: {
            tags: ['orgs'],
            params: OrgParams,
            body: AccessPolicyWrite,
            response: { 200: AccessPolicy, ...writes },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.setOrg(token(req.headers.cookie), req.params.slug, req.body),
          ),
      );
      done();
    });
  };
}
