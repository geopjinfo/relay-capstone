import { z } from 'zod';
import {
  CSRF_HEADER,
  ErrorBody,
  OrgSettingParams,
  Setting,
  SettingParams,
  SettingsList,
  SettingWrite,
  WorkspaceSetting,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import { toErrorResult } from '../controllers/http-result.js';
import type { createSettingsController } from '../controllers/settings-controller.js';
import { actorOf } from './auth-prehandler.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';

const errors = { 400: ErrorBody, 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };
const tags = ['settings'];
const csrfHeaders = z.looseObject({
  [CSRF_HEADER]: z.string().optional().describe('Send 1 for cookie-authenticated writes.'),
});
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
            'Set a runtime setting at the supplied version; null clears the workspace value so the org value or default applies. Security policy writes require an admin session. Other writes also accept an API key with settings:manage. ' +
            'Cookie sessions require x-relay-csrf: 1.',
          params: SettingParams,
          headers: csrfHeaders,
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
    app.put(
      '/settings/org/:key',
      {
        bodyLimit: 1_024,
        schema: {
          tags,
          description:
            'Set a runtime setting for the whole organization at the supplied org_version; null clears it. ' +
            'Workspaces inherit it unless the setting lets them override. Requires a workspace admin session ' +
            'whose user is an organization owner or admin; API keys are refused. Cookie sessions require x-relay-csrf: 1.',
          params: OrgSettingParams,
          headers: csrfHeaders,
          body: SettingWrite,
          response: { 200: WorkspaceSetting, 409: ErrorBody, 413: ErrorBody, ...errors },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.putOrg(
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
