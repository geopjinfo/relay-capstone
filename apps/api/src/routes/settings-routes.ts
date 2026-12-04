import { z } from 'zod';
import {
  CSRF_HEADER,
  ErrorBody,
  Setting,
  SettingParams,
  SettingsList,
  SettingWrite,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import { toErrorResult } from '../controllers/http-result.js';
import type { createSettingsController } from '../controllers/settings-controller.js';
import { actorOf } from './auth-prehandler.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';

const errors = { 400: ErrorBody, 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };
const tags = ['settings'];
const writeDenied = toErrorResult({
  code: 'forbidden',
  message: 'This setting cannot be changed by this request',
});

export function settingsRoutes(
  controller: ReturnType<typeof createSettingsController>,
): RouteRegistrar {
  return (app) => {
    app.get(
      '/settings/runtime',
      {
        schema: {
          tags,
          description:
            'List effective settings and their sources. Requires an admin session or an API key with settings:manage.',
          response: { 200: SettingsList, ...errors },
        },
      },
      async (req, reply) => sendResult(reply, await controller.list(actorOf(req))),
    );
    app.get(
      '/settings/runtime/:key',
      {
        schema: {
          tags,
          description:
            'Get one effective setting and its source. Requires an admin session or an API key with settings:manage.',
          params: SettingParams,
          response: { 200: Setting, ...errors },
        },
      },
      async (req, reply) => sendResult(reply, await controller.get(req.params.key, actorOf(req))),
    );
    app.put(
      '/settings/runtime/:key',
      {
        bodyLimit: 1_024,
        onRequest(req, reply, done) {
          const actor = actorOf(req);
          if (actor === undefined || actor.kind === 'demo_token') {
            sendResult(reply, writeDenied);
            return;
          }
          done();
        },
        schema: {
          tags,
          description:
            'Set a runtime setting at the supplied version. Requires an admin session or an API key with settings:manage. ' +
            'Cookie sessions require x-relay-csrf: 1.',
          params: SettingParams,
          headers: z.looseObject({
            [CSRF_HEADER]: z
              .string()
              .optional()
              .describe('Send 1 for cookie-authenticated writes.'),
          }),
          body: SettingWrite,
          response: { 200: Setting, 409: ErrorBody, 413: ErrorBody, ...errors },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.put(
            req.params.key,
            req.body,
            actorOf(req),
            req.log,
            auditSourceFor(req),
          ),
        ),
    );
  };
}
