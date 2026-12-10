import { z } from 'zod';
import {
  ErrorBody,
  NoBody,
  OrgDomain,
  OrgDomainCreate,
  OrgDomainParams,
  OrgSso,
  OrgSsoEnforce,
  OrgSsoWrite,
} from '@relay/contract';
import type { RelayFastify, RouteRegistrar } from '../app.js';
import type { OrgSsoController } from '../controllers/org-sso-controller.js';
import { errorBody } from '../controllers/http-result.js';
import { ERROR_STATUS } from '../controllers/error-map.js';
import { sessionTokenFrom } from '../lib/session-token.js';
import type { SecurityEventSink } from '../observability/security-events.js';
import { csrfHeaderOk } from './auth-prehandler.js';
import { EMPTY_BODY_BYTES, SMALL_BODY_BYTES } from './body-limits.js';
import { sendResult } from './send-result.js';

const reads = { 400: ErrorBody, 401: ErrorBody, 403: ErrorBody, 404: ErrorBody, 500: ErrorBody };
const writes = { ...reads, 409: ErrorBody, 413: ErrorBody, 415: ErrorBody, 503: ErrorBody };
const OrgParams = z.strictObject({ slug: z.string().min(1).max(100) });
// Domains are stored lower-case with no trailing dot, as the create body's check leaves them.
const domainOf = (raw: string): string => raw.toLowerCase().replace(/\.$/, '');

/**
 * Per-org SSO settings (REQ-736 part one): production, multi mode, RELAY_ORG_SSO. Like the other
 * org routes they read the session cookie in their own plugin scope and need the CSRF header on
 * every unsafe request.
 */
export function orgSsoRoutes(
  controller: OrgSsoController,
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
        '/orgs/:slug/sso',
        { schema: { tags: ['orgs'], params: OrgParams, response: { 200: OrgSso, ...reads } } },
        async (req, reply) =>
          sendResult(reply, await controller.get(token(req.headers.cookie), req.params.slug)),
      );
      app.put(
        '/orgs/:slug/sso',
        {
          bodyLimit: SMALL_BODY_BYTES,
          schema: {
            tags: ['orgs'],
            params: OrgParams,
            body: OrgSsoWrite,
            response: { 200: OrgSso, ...writes },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.put(token(req.headers.cookie), req.params.slug, req.body),
          ),
      );
      app.patch(
        '/orgs/:slug/sso',
        {
          bodyLimit: SMALL_BODY_BYTES,
          schema: {
            tags: ['orgs'],
            params: OrgParams,
            body: OrgSsoEnforce,
            response: { 200: OrgSso, ...writes },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.enforce(token(req.headers.cookie), req.params.slug, req.body),
          ),
      );
      app.delete(
        '/orgs/:slug/sso',
        {
          bodyLimit: EMPTY_BODY_BYTES,
          schema: { tags: ['orgs'], params: OrgParams, response: { 204: NoBody, ...writes } },
        },
        async (req, reply) =>
          sendResult(reply, await controller.remove(token(req.headers.cookie), req.params.slug)),
      );
      app.post(
        '/orgs/:slug/sso/domains',
        {
          bodyLimit: SMALL_BODY_BYTES,
          schema: {
            tags: ['orgs'],
            params: OrgParams,
            body: OrgDomainCreate,
            response: { 201: OrgDomain, ...writes },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.addDomain(token(req.headers.cookie), req.params.slug, req.body),
          ),
      );
      app.post(
        '/orgs/:slug/sso/domains/:domain/verify',
        {
          bodyLimit: EMPTY_BODY_BYTES,
          schema: {
            tags: ['orgs'],
            params: OrgDomainParams,
            response: { 200: OrgDomain, ...writes },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.verifyDomain(
              token(req.headers.cookie),
              req.params.slug,
              domainOf(req.params.domain),
            ),
          ),
      );
      app.delete(
        '/orgs/:slug/sso/domains/:domain',
        {
          bodyLimit: EMPTY_BODY_BYTES,
          schema: { tags: ['orgs'], params: OrgDomainParams, response: { 204: NoBody, ...writes } },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.removeDomain(
              token(req.headers.cookie),
              req.params.slug,
              domainOf(req.params.domain),
            ),
          ),
      );
      done();
    });
  };
}
