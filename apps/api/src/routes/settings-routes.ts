import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CSRF_HEADER,
  ErrorBody,
  OrgSettingParams,
  RuntimeSettingParams,
  Setting,
  SettingHistory,
  SettingRollback,
  SettingsRollback,
  SettingParams,
  LimitsList,
  SettingsDocument,
  SettingsImport,
  SettingsImportResult,
  SettingsList,
  SettingWrite,
  WorkspaceSetting,
  WorkspaceSettingsList,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import { toErrorResult } from '../controllers/http-result.js';
import type { createSettingsController } from '../controllers/settings-controller.js';
import { actorOf } from './auth-prehandler.js';
import { auditSourceFor } from './audit-source.js';
import { SMALL_BODY_BYTES } from './body-limits.js';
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

// Refuse anonymous and demo-token writes before the body is read, as the PUT does.
function writersOnly(req: FastifyRequest, reply: FastifyReply, done: () => void) {
  const actor = actorOf(req);
  if (actor === undefined || actor.kind === 'demo_token') {
    sendResult(reply, writeDenied);
    return;
  }
  done();
}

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
      '/settings/limits',
      {
        schema: {
          tags,
          description:
            'List every limit the api enforces with its effective value, source and flag. Requires an admin session or an API key with settings:manage.',
          response: { 200: LimitsList, ...errors },
        },
      },
      async (req, reply) => sendResult(reply, await controller.limits(actorOf(req))),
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
        onRequest: writersOnly,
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
    app.get(
      '/settings/runtime/:key/history',
      {
        schema: {
          tags,
          description:
            "List a runtime setting's workspace versions, newest first, at most 100, from the audit trail. " +
            'Requires an admin session or an API key with settings:manage.',
          params: RuntimeSettingParams,
          response: { 200: SettingHistory, ...errors },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.history(req.params.key, actorOf(req))),
    );
    app.post(
      '/settings/runtime/:key/rollback',
      {
        bodyLimit: 1_024,
        onRequest: writersOnly,
        schema: {
          tags,
          description:
            'Set the workspace value back to what to_version set, at the observed version; audited as a change. ' +
            'Requires an admin session or an API key with settings:manage. Cookie sessions require x-relay-csrf: 1.',
          params: RuntimeSettingParams,
          headers: csrfHeaders,
          body: SettingRollback,
          response: {
            200: WorkspaceSetting,
            404: ErrorBody,
            409: ErrorBody,
            413: ErrorBody,
            ...errors,
          },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.rollback(
            req.params.key,
            req.body,
            actorOf(req),
            req.log,
            auditSourceFor(req),
          ),
        ),
    );
    app.post(
      '/settings/runtime/rollback',
      {
        bodyLimit: 1_024,
        onRequest: writersOnly,
        schema: {
          tags,
          description:
            'Put every runtime setting back to the workspace value it had just before `before`, in one transaction, ' +
            'with the observed version of each. Requires an admin session or an API key with settings:manage. ' +
            'Cookie sessions require x-relay-csrf: 1.',
          headers: csrfHeaders,
          body: SettingsRollback,
          response: {
            200: WorkspaceSettingsList,
            409: ErrorBody,
            413: ErrorBody,
            422: ErrorBody,
            ...errors,
          },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.rollbackSection(req.body, actorOf(req), req.log, auditSourceFor(req)),
        ),
    );
    app.get(
      '/settings/export',
      {
        schema: {
          tags,
          description:
            "Export the workspace's own runtime setting values as a settings document; null means it inherits. " +
            'Requires an admin session or an API key with settings:manage.',
          response: { 200: SettingsDocument, ...errors },
        },
      },
      async (req, reply) => sendResult(reply, await controller.exportDocument(actorOf(req))),
    );
    app.post(
      '/settings/import',
      {
        bodyLimit: SMALL_BODY_BYTES,
        onRequest: writersOnly,
        schema: {
          tags,
          description:
            'Diff a settings document against the workspace (apply false), or write every change in one transaction ' +
            'with the observed version of each key (apply true). Requires an admin session or an API key with ' +
            'settings:manage; session settings need a session. Cookie sessions require x-relay-csrf: 1.',
          headers: csrfHeaders,
          body: SettingsImport,
          response: { 200: SettingsImportResult, 409: ErrorBody, 413: ErrorBody, ...errors },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.importDocument(req.body, actorOf(req), req.log, auditSourceFor(req)),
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
