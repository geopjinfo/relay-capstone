import {
  ApiKey,
  ApiKeyList,
  ApiKeyParams,
  CreateApiKeyRequest,
  CreatedApiKey,
  ErrorBody,
  NoBody,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { ApiKeyController } from '../controllers/api-key-controller.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';
import { EMPTY_BODY_BYTES, SMALL_BODY_BYTES } from './body-limits.js';

// 403: an API key calling these gets `forbidden`; only the demo token manages keys (D-284).
const always = { 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };
const reads = { ...always, 400: ErrorBody, 404: ErrorBody };
const writes = { ...reads, 413: ErrorBody, 415: ErrorBody };

/**
 * Key management (REQ-212). Registered only with `RELAY_API_KEYS` on, so the graded route set is
 * the v1 one. Keys never come back after the create answer.
 */
export function apiKeyRoutes(controller: ApiKeyController): RouteRegistrar {
  return (app) => {
    app.post(
      '/api-keys',
      {
        bodyLimit: SMALL_BODY_BYTES,
        schema: {
          tags: ['api-keys'],
          body: CreateApiKeyRequest,
          response: { 201: CreatedApiKey, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.create(req.body, req.log, auditSourceFor(req))),
    );
    app.get(
      '/api-keys',
      { schema: { tags: ['api-keys'], response: { 200: ApiKeyList, ...always } } },
      async (_req, reply) => sendResult(reply, await controller.list()),
    );
    app.get(
      '/api-keys/:keyId',
      { schema: { tags: ['api-keys'], params: ApiKeyParams, response: { 200: ApiKey, ...reads } } },
      async (req, reply) => sendResult(reply, await controller.get(req.params.keyId)),
    );
    app.post(
      '/api-keys/:keyId/revoke',
      {
        bodyLimit: EMPTY_BODY_BYTES,
        schema: {
          tags: ['api-keys'],
          params: ApiKeyParams,
          body: NoBody,
          response: { 200: ApiKey, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.revoke(req.params.keyId, req.log, auditSourceFor(req))),
    );
  };
}
