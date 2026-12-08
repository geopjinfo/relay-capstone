import type {
  ErrorBody,
  VersionDetail,
  VersionGit,
  VersionList,
  Workflow,
  WorkflowDiff,
} from '@relay/contract';
import { diffDefinitions } from '../lib/definition-diff.js';
import { redactDefinition } from '../lib/redact.js';
import type { AuditSource } from '../lib/audit-source.js';
import type { Actor } from '../lib/permissions.js';
import type { Logger } from '../observability/logger.js';
import type { VersionRef, WorkflowService } from '../services/workflow-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';
import { toWorkflow } from './workflow-mappers.js';

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

/** The Git deploy that published a version, as the api shows it (REQ-506). */
const gitView = (
  git: { readonly commit: string; readonly pullRequest: string | null } | null,
): VersionGit | null =>
  git === null ? null : { commit: git.commit, pull_request: git.pullRequest };

/** Version history, diff and rollback (REQ-221). */
export interface VersionController {
  list(id: string, page: { readonly limit: number; readonly before?: number }): Res<VersionList>;
  get(id: string, version: number): Res<VersionDetail>;
  diff(id: string, from: VersionRef, to: VersionRef): Res<WorkflowDiff>;
  rollback(
    id: string,
    version: number,
    log: Logger,
    source: AuditSource,
    actor: Actor | undefined,
    clientIp: string,
  ): Res<Workflow>;
}

export function createVersionController(service: WorkflowService): VersionController {
  return {
    async list(id, page) {
      const res = await service.listVersions(id, page);
      if (!res.ok) return toErrorResult(res.error);
      const { workflow, draftChanged, versions, nextBefore } = res.value;
      return {
        status: SUCCESS_STATUS.listVersions,
        body: {
          workflow_id: workflow.id,
          published_version: workflow.publishedVersion,
          draft_changed: draftChanged,
          versions: versions.map((v) => ({
            version: v.version,
            created_at: v.createdAt.toISOString(),
            serving: v.version === workflow.publishedVersion,
            git: gitView(v.git),
          })),
          next_before: nextBefore,
        },
      };
    },
    async get(id, version) {
      const res = await service.getVersion(id, version);
      if (!res.ok) return toErrorResult(res.error);
      const { version: v, serving } = res.value;
      return {
        status: SUCCESS_STATUS.getVersion,
        body: {
          workflow_id: v.workflowId,
          version: v.version,
          created_at: v.createdAt.toISOString(),
          serving,
          git: gitView(v.git),
          definition: redactDefinition(v.definition),
        },
      };
    },
    async diff(id, from, to) {
      const res = await service.diffPair(id, from, to);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.diffVersions,
        body: {
          workflow_id: id,
          from,
          to,
          changes: diffDefinitions(res.value.from, res.value.to),
        },
      };
    },
    async rollback(id, version, log, source, actor, clientIp) {
      const res = await service.rollback(id, version, log, source, actor, clientIp);
      return res.ok
        ? {
            status: SUCCESS_STATUS.rollback,
            body: toWorkflow(res.value.workflow, res.value.warnings),
          }
        : toErrorResult(res.error);
    },
  };
}
