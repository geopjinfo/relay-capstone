import {
  CatalogConnections,
  CheckConnectionRequest,
  Connection,
  ConnectionCheck,
  ConnectionConsentCallbackQuery,
  ConnectionConsentStart,
  ConnectionList,
  ConnectionUsage,
  ConnectionParams,
  ErrorBody,
  NoBody,
  PutConnectionRequest,
} from '@relay/contract';
import type { RelayFastify, RouteRegistrar } from '../app.js';
import type { ConnectionConsentController } from '../controllers/connection-consent-controller.js';
import type { ConnectionController } from '../controllers/connection-controller.js';
import { toErrorResult } from '../controllers/http-result.js';
import { auditSourceFor } from './audit-source.js';
import { actorOf } from './auth-prehandler.js';
import { sendResult } from './send-result.js';

const always = { 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };
const reads = { ...always, 400: ErrorBody, 404: ErrorBody };
const writes = { ...reads, 413: ErrorBody, 415: ErrorBody };

/**
 * Connections (REQ-460). Registered only with `RELAY_CONNECTIONS` on, so the graded route set is
 * the v1 one. Credentials go in and never come out: answers carry settings, origins and versions.
 */
const sessionRequired = toErrorResult({
  code: 'forbidden',
  message: 'Consenting to a connection requires a signed-in session',
});

export function connectionRoutes(
  controller: ConnectionController,
  /** OAuth2 consent (REQ-466 part two). */
  consent?: ConnectionConsentController,
): RouteRegistrar {
  return (app) => {
    if (consent !== undefined) registerConsent(app, consent);
    app.put(
      '/connections/:name',
      {
        schema: {
          tags: ['connections'],
          params: ConnectionParams,
          body: PutConnectionRequest,
          response: { 201: Connection, ...writes, 422: ErrorBody },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.put(req.params.name, req.body, req.log, auditSourceFor(req)),
        ),
    );
    app.get(
      '/catalog/connections',
      {
        schema: {
          tags: ['connections'],
          description:
            "Each connection by name with its type and the idempotency support an admin declared for it, so the builder can say whether a step that uses it is sent once (REQ-480) and offer only connections that can carry an imported operation's scheme (REQ-494). Nothing else about a connection is shown here.",
          response: { 200: CatalogConnections, ...always },
        },
      },
      async (_req, reply) => sendResult(reply, await controller.catalog()),
    );
    app.get(
      '/connections',
      { schema: { tags: ['connections'], response: { 200: ConnectionList, ...always } } },
      async (_req, reply) => sendResult(reply, await controller.list()),
    );
    app.get(
      '/connections/:name',
      {
        schema: {
          tags: ['connections'],
          params: ConnectionParams,
          response: { 200: Connection, ...reads },
        },
      },
      async (req, reply) => sendResult(reply, await controller.get(req.params.name)),
    );
    app.get(
      '/connections/:name/usage',
      {
        schema: {
          tags: ['connections'],
          params: ConnectionParams,
          response: { 200: ConnectionUsage, ...reads },
        },
      },
      async (req, reply) => sendResult(reply, await controller.usage(req.params.name)),
    );
    // A live call to a vendor with the stored credential: through the SSRF guard, GET only.
    app.post(
      '/connections/:name/check',
      {
        schema: {
          tags: ['connections'],
          params: ConnectionParams,
          body: CheckConnectionRequest,
          response: { 200: ConnectionCheck, ...writes, 422: ErrorBody },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.check(req.params.name, req.body.url, req.log, auditSourceFor(req)),
        ),
    );
    for (const [verb, enabled] of [
      ['disable', false],
      ['enable', true],
    ] as const) {
      app.post(
        `/connections/:name/${verb}`,
        {
          schema: {
            tags: ['connections'],
            params: ConnectionParams,
            body: NoBody,
            response: { 200: Connection, ...writes },
          },
        },
        async (req, reply) =>
          sendResult(
            reply,
            await controller.setEnabled(req.params.name, enabled, req.log, auditSourceFor(req)),
          ),
      );
    }
  };
}

function registerConsent(app: RelayFastify, consent: ConnectionConsentController): void {
  app.post(
    '/connections/:name/consent',
    {
      schema: {
        tags: ['connections'],
        description:
          "Starts a person's OAuth2 consent for an oauth2_authorization_code connection: answers the provider's address and sets a short-lived cookie the callback checks (REQ-466).",
        params: ConnectionParams,
        body: NoBody,
        response: { 200: ConnectionConsentStart, ...writes, 422: ErrorBody },
      },
    },
    async (req, reply) => {
      if (actorOf(req)?.kind !== 'session') return sendResult(reply, sessionRequired);
      return sendResult(reply, await consent.start(req.params.name, req.log));
    },
  );
  // The provider sends the person's browser here; every outcome redirects to the console.
  app.get(
    '/connections/oauth/callback',
    {
      schema: {
        tags: ['connections'],
        querystring: ConnectionConsentCallbackQuery,
        response: { 302: NoBody, ...reads },
      },
    },
    async (req, reply) => {
      const actor = actorOf(req);
      if (actor?.kind !== 'session') return sendResult(reply, sessionRequired);
      return sendResult(
        reply,
        await consent.callback(
          req.query,
          req.headers.cookie,
          actor.userId,
          req.log,
          auditSourceFor(req),
        ),
      );
    },
  );
  app.post(
    '/connections/:name/disconnect',
    {
      schema: {
        tags: ['connections'],
        params: ConnectionParams,
        body: NoBody,
        response: { 200: Connection, ...writes, 422: ErrorBody },
      },
    },
    async (req, reply) =>
      sendResult(reply, await consent.disconnect(req.params.name, req.log, auditSourceFor(req))),
  );
}
