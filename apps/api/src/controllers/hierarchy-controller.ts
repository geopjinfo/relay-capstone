import type { ProjectCreate, ProjectGrantRole, ProjectUpdate } from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Actor } from '../lib/permissions.js';
import type { HierarchyService } from '../services/hierarchy-service.js';
import type { Result } from '../services/result.js';
import { SUCCESS_STATUS, toErrorResult } from './http-result.js';

const S = SUCCESS_STATUS;

function response<T>(result: Result<T>, status: number) {
  return result.ok ? { status, body: result.value } : toErrorResult(result.error);
}

export function createHierarchyController(service: HierarchyService) {
  return {
    organization: async (actor: Actor | undefined) =>
      response(await service.organization(actor), S.getHierarchy),
    workspace: async (actor: Actor | undefined) =>
      response(await service.workspace(actor), S.getHierarchy),
    projects: async (actor: Actor | undefined) =>
      response(await service.projects(actor), S.getHierarchy),
    renameOrganization: async (actor: Actor | undefined, source: AuditSource, name: string) =>
      response(await service.renameOrganization(actor, source, name), S.renameHierarchy),
    renameWorkspace: async (actor: Actor | undefined, source: AuditSource, name: string) =>
      response(await service.renameWorkspace(actor, source, name), S.renameHierarchy),
    createProject: async (actor: Actor | undefined, source: AuditSource, body: ProjectCreate) =>
      response(
        await service.createProject(actor, source, body.name, body.parent_id),
        S.createProject,
      ),
    updateProject: async (
      actor: Actor | undefined,
      source: AuditSource,
      projectId: string,
      body: ProjectUpdate,
    ) =>
      response(
        await service.updateProject(actor, source, projectId, {
          ...(body.name === undefined ? {} : { name: body.name }),
          ...(body.parent_id === undefined ? {} : { parentId: body.parent_id }),
        }),
        S.renameHierarchy,
      ),
    deleteProject: async (actor: Actor | undefined, source: AuditSource, projectId: string) =>
      response(await service.deleteProject(actor, source, projectId), S.deleteProject),
    assignProject: async (
      actor: Actor | undefined,
      source: AuditSource,
      workflowId: string,
      projectId: string,
    ) =>
      response(await service.assignProject(actor, source, workflowId, projectId), S.assignProject),
    projectGrants: async (actor: Actor | undefined, projectId: string) =>
      response(await service.projectGrants(actor, projectId), S.getHierarchy),
    setProjectGrant: async (
      actor: Actor | undefined,
      source: AuditSource,
      projectId: string,
      userId: string,
      role: ProjectGrantRole,
    ) =>
      response(
        await service.setProjectGrant(actor, source, projectId, userId, role),
        S.renameHierarchy,
      ),
    removeProjectGrant: async (
      actor: Actor | undefined,
      source: AuditSource,
      projectId: string,
      userId: string,
    ) =>
      response(await service.removeProjectGrant(actor, source, projectId, userId), S.deleteProject),
  };
}

export type HierarchyController = ReturnType<typeof createHierarchyController>;
