import {
  CSRF_HEADER,
  ErrorBody,
  HierarchyNameWrite,
  NoBody,
  Organization,
  Project,
  ProjectCreate,
  ProjectGrant,
  ProjectGrantParams,
  ProjectGrants,
  ProjectGrantWrite,
  ProjectParams,
  ProjectUpdate,
  Projects,
  WorkflowParams,
  WorkflowProjectWrite,
  Workspace,
  flagOn,
  type RelayProfile,
  type ResolvedFlag,
} from '@relay/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RouteRegistrar } from '../app.js';
import type { HierarchyController } from '../controllers/hierarchy-controller.js';
import type { HttpResult } from '../controllers/http-result.js';
import { auditSourceFor } from './audit-source.js';
import { actorOf } from './auth-prehandler.js';
import { SMALL_BODY_BYTES } from './body-limits.js';
import { sendResult } from './send-result.js';

const errors = {
  400: ErrorBody,
  401: ErrorBody,
  403: ErrorBody,
  404: ErrorBody,
  500: ErrorBody,
  503: ErrorBody,
};
const tags = ['hierarchy'];
const csrfHeaders = z.looseObject({ [CSRF_HEADER]: z.literal('1') });
const writes = { ...errors, 413: ErrorBody, 415: ErrorBody };
const nameWrite = { tags, headers: csrfHeaders, body: HierarchyNameWrite };

/** Organization, workspace and project routes (REQ-448): production, behind the flag. */
export function hierarchyRoutes(
  controller: HierarchyController,
  config: { readonly profile: RelayProfile; readonly flags: readonly ResolvedFlag[] },
): RouteRegistrar {
  return (app) => {
    if (config.profile !== 'production' || !flagOn(config.flags, 'RELAY_WORKSPACE_PROJECTS'))
      return;

    function send(req: FastifyRequest, reply: FastifyReply, result: HttpResult<unknown>) {
      if (result.status < 400 && req.method !== 'GET') {
        req.log.info(
          { route: req.routeOptions.url, method: req.method },
          'workspace hierarchy updated',
        );
      }
      return sendResult(reply, result);
    }

    app.get(
      '/organization',
      { schema: { tags, response: { 200: Organization, ...errors } } },
      async (req, reply) => send(req, reply, await controller.organization(actorOf(req))),
    );
    app.get(
      '/workspace',
      { schema: { tags, response: { 200: Workspace, ...errors } } },
      async (req, reply) => send(req, reply, await controller.workspace(actorOf(req))),
    );
    app.get(
      '/projects',
      { schema: { tags, response: { 200: Projects, ...errors } } },
      async (req, reply) => send(req, reply, await controller.projects(actorOf(req))),
    );
    app.patch(
      '/organization',
      {
        bodyLimit: SMALL_BODY_BYTES,
        schema: { ...nameWrite, response: { 200: Organization, ...writes } },
      },
      async (req, reply) =>
        send(
          req,
          reply,
          await controller.renameOrganization(actorOf(req), auditSourceFor(req), req.body.name),
        ),
    );
    app.patch(
      '/workspace',
      {
        bodyLimit: SMALL_BODY_BYTES,
        schema: { ...nameWrite, response: { 200: Workspace, ...writes } },
      },
      async (req, reply) =>
        send(
          req,
          reply,
          await controller.renameWorkspace(actorOf(req), auditSourceFor(req), req.body.name),
        ),
    );
    app.post(
      '/projects',
      {
        bodyLimit: SMALL_BODY_BYTES,
        schema: {
          tags,
          headers: csrfHeaders,
          body: ProjectCreate,
          response: { 201: Project, ...writes, 409: ErrorBody },
        },
      },
      async (req, reply) =>
        send(
          req,
          reply,
          await controller.createProject(actorOf(req), auditSourceFor(req), req.body),
        ),
    );
    app.patch(
      '/projects/:projectId',
      {
        bodyLimit: SMALL_BODY_BYTES,
        schema: {
          tags,
          headers: csrfHeaders,
          params: ProjectParams,
          body: ProjectUpdate,
          response: { 200: Project, ...writes, 409: ErrorBody },
        },
      },
      async (req, reply) =>
        send(
          req,
          reply,
          await controller.updateProject(
            actorOf(req),
            auditSourceFor(req),
            req.params.projectId,
            req.body,
          ),
        ),
    );
    app.delete(
      '/projects/:projectId',
      {
        schema: {
          tags,
          headers: csrfHeaders,
          params: ProjectParams,
          response: { 204: NoBody, ...errors, 409: ErrorBody },
        },
      },
      async (req, reply) =>
        send(
          req,
          reply,
          await controller.deleteProject(actorOf(req), auditSourceFor(req), req.params.projectId),
        ),
    );
    app.get(
      '/projects/:projectId/grants',
      { schema: { tags, params: ProjectParams, response: { 200: ProjectGrants, ...errors } } },
      async (req, reply) =>
        send(req, reply, await controller.projectGrants(actorOf(req), req.params.projectId)),
    );
    app.put(
      '/projects/:projectId/grants/:userId',
      {
        bodyLimit: SMALL_BODY_BYTES,
        schema: {
          tags,
          headers: csrfHeaders,
          params: ProjectGrantParams,
          body: ProjectGrantWrite,
          response: { 200: ProjectGrant, ...writes, 409: ErrorBody },
        },
      },
      async (req, reply) =>
        send(
          req,
          reply,
          await controller.setProjectGrant(
            actorOf(req),
            auditSourceFor(req),
            req.params.projectId,
            req.params.userId,
            req.body.role,
          ),
        ),
    );
    app.delete(
      '/projects/:projectId/grants/:userId',
      {
        schema: {
          tags,
          headers: csrfHeaders,
          params: ProjectGrantParams,
          response: { 204: NoBody, ...errors },
        },
      },
      async (req, reply) =>
        send(
          req,
          reply,
          await controller.removeProjectGrant(
            actorOf(req),
            auditSourceFor(req),
            req.params.projectId,
            req.params.userId,
          ),
        ),
    );
    app.put(
      '/workflows/:workflowId/project',
      {
        bodyLimit: SMALL_BODY_BYTES,
        schema: {
          tags,
          headers: csrfHeaders,
          params: WorkflowParams,
          body: WorkflowProjectWrite,
          response: { 204: NoBody, ...writes },
        },
      },
      async (req, reply) =>
        send(
          req,
          reply,
          await controller.assignProject(
            actorOf(req),
            auditSourceFor(req),
            req.params.workflowId,
            req.body.project_id,
          ),
        ),
    );
  };
}
