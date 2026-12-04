import { ErrorBody, Setting, SettingParams, SettingsList, SettingWrite } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { createSettingsController } from '../controllers/settings-controller.js';
import { actorOf } from './auth-prehandler.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';

const errors = { 400: ErrorBody, 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };
const tags = ['settings'];
export function settingsRoutes(
  controller: ReturnType<typeof createSettingsController>,
): RouteRegistrar {
  return (app) => {
    app.get(
      '/settings/runtime',
      {
        schema: {
          tags,
          description: 'List effective settings and their sources.',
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
          description: 'Get one effective setting and its source.',
          params: SettingParams,
          response: { 200: Setting, ...errors },
        },
      },
      async (req, reply) => sendResult(reply, await controller.get(req.params.key, actorOf(req))),
    );
    app.put(
      '/settings/runtime/:key',
      {
        schema: {
          tags,
          description: 'Set a runtime setting at the supplied version. Requires x-relay-csrf: 1.',
          params: SettingParams,
          body: SettingWrite,
          response: { 200: Setting, 409: ErrorBody, ...errors },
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
