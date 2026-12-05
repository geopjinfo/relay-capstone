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
    createProject: async (actor: Actor | undefined, source: AuditSource, name: string) =>
      response(await service.createProject(actor, source, name), S.createProject),
    renameProject: async (
      actor: Actor | undefined,
      source: AuditSource,
      projectId: string,
      name: string,
    ) => response(await service.renameProject(actor, source, projectId, name), S.renameHierarchy),
    deleteProject: async (actor: Actor | undefined, source: AuditSource, projectId: string) =>
      response(await service.deleteProject(actor, source, projectId), S.deleteProject),
    assignProject: async (
      actor: Actor | undefined,
      source: AuditSource,
      workflowId: string,
      projectId: string,
    ) =>
      response(await service.assignProject(actor, source, workflowId, projectId), S.assignProject),
  };
}

export type HierarchyController = ReturnType<typeof createHierarchyController>;
