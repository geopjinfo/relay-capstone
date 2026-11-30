import {
  ErrorBody,
  NoBody,
  PutSecretRequest,
  Secret,
  SecretList,
  SecretParams,
  SecretVersion,
  SecretVersionParams,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { SecretController } from '../controllers/secret-controller.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';

const always = { 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };
const reads = { ...always, 400: ErrorBody, 404: ErrorBody };
const writes = { ...reads, 413: ErrorBody, 415: ErrorBody };

/**
 * The secrets store (REQ-223). Registered only with `RELAY_SECRETS` on, so the graded route set
 * is the v1 one. Values go in and never come out: every answer is names, versions and dates.
 */
export function secretRoutes(controller: SecretController): RouteRegistrar {
  return (app) => {
    app.put(
      '/secrets/:name',
      {
        schema: {
          tags: ['secrets'],
          params: SecretParams,
          body: PutSecretRequest,
          response: { 201: SecretVersion, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.put(req.params.name, req.body, req.log, auditSourceFor(req)),
        ),
    );
    app.get(
      '/secrets',
      { schema: { tags: ['secrets'], response: { 200: SecretList, ...always } } },
      async (_req, reply) => sendResult(reply, await controller.list()),
    );
    app.get(
      '/secrets/:name',
      { schema: { tags: ['secrets'], params: SecretParams, response: { 200: Secret, ...reads } } },
      async (req, reply) => sendResult(reply, await controller.get(req.params.name)),
    );
    app.post(
      '/secrets/:name/versions/:version/revoke',
      {
        schema: {
          tags: ['secrets'],
          params: SecretVersionParams,
          body: NoBody,
          response: { 200: SecretVersion, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.revoke(
            req.params.name,
            req.params.version,
            req.log,
            auditSourceFor(req),
          ),
        ),
    );
  };
}
