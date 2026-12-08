import type { ErrorBody, GitSourceResponse, PutGitSourceRequest } from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import { gitFileUrl } from '../lib/git-file-url.js';
import type { GitSourceService, GitSourceView } from '../services/git-source-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

export interface GitSourceController {
  get(workflowId: string): Res<GitSourceResponse>;
  put(
    workflowId: string,
    body: PutGitSourceRequest,
    actor: string,
    source: AuditSource,
  ): Res<GitSourceResponse>;
  remove(workflowId: string, source: AuditSource): Res<null>;
}

const toWire = (g: GitSourceView | null): GitSourceResponse => ({
  git:
    g === null
      ? null
      : {
          workflow_id: g.workflowId,
          repository: g.repository,
          path: g.path,
          ref: g.ref,
          commit: g.commitSha,
          file_url: gitFileUrl(g.repository, g.commitSha, g.path),
          updated_by: g.updatedBy,
          updated_at: g.updatedAt.toISOString(),
        },
});

export function createGitSourceController(service: GitSourceService): GitSourceController {
  return {
    async get(workflowId) {
      const res = await service.get(workflowId);
      return res.ok
        ? { status: SUCCESS_STATUS.getGitSource, body: toWire(res.value) }
        : toErrorResult(res.error);
    },
    async put(workflowId, body, actor, source) {
      const res = await service.put(
        workflowId,
        { repository: body.repository, path: body.path, ref: body.ref, commitSha: body.commit },
        actor,
        source,
      );
      return res.ok
        ? { status: SUCCESS_STATUS.putGitSource, body: toWire(res.value) }
        : toErrorResult(res.error);
    },
    async remove(workflowId, source) {
      const res = await service.remove(workflowId, source);
      return res.ok
        ? { status: SUCCESS_STATUS.deleteGitSource, body: null }
        : toErrorResult(res.error);
    },
  };
}
