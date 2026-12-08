import type {
  AuditRepository,
  GitSource,
  NewGitSource,
  UnitOfWork,
  WorkflowGitSourceRepository,
  WorkflowRepository,
} from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

export interface GitSourceRepositories {
  readonly workflows: Pick<WorkflowRepository, 'get' | 'getForUpdate'>;
  readonly workflowGitSources: WorkflowGitSourceRepository;
  readonly audit: Pick<AuditRepository, 'append'>;
}

/** What controllers see of a link; they never import the db package. */
export type GitSourceView = GitSource;
export type GitSourceInput = NewGitSource;

export interface GitSourceService {
  get(workflowId: string): Promise<Result<GitSource | null>>;
  put(
    workflowId: string,
    input: NewGitSource,
    actor: string,
    source: AuditSource,
  ): Promise<Result<GitSource>>;
  /** Detaches the workflow from Git; a workflow with no link is already detached. */
  remove(workflowId: string, source: AuditSource): Promise<Result<null>>;
}

const target = (workflowId: string) =>
  ({ area: 'workflows', targetType: 'workflow', targetId: workflowId }) as const;

/** Workflows kept in Git (REQ-504): the link a deploy sets and the console reads. */
export function createGitSourceService(deps: {
  readonly uow: UnitOfWork<GitSourceRepositories>;
}): GitSourceService {
  const { uow } = deps;
  const missing = (workflowId: string) => fail('not_found', `Workflow ${workflowId} not found`);
  return {
    get: (workflowId) =>
      uow.transaction(async (repos) =>
        (await repos.workflows.get(workflowId)) === null
          ? missing(workflowId)
          : ok(await repos.workflowGitSources.get(workflowId)),
      ),

    put: (workflowId, input, actor, source) =>
      uow.transaction(async (repos) => {
        // The workflow row first, as every definition write takes it, then the link.
        if ((await repos.workflows.getForUpdate(workflowId)) === null) return missing(workflowId);
        const saved = await repos.workflowGitSources.put(workflowId, input, actor);
        await recordAudit(repos.audit, source, {
          ...target(workflowId),
          action: 'git_linked',
          summary: {
            repository: saved.repository,
            path: saved.path,
            ref: saved.ref,
            git_commit: saved.commitSha,
          },
        });
        return ok(saved);
      }),

    remove: (workflowId, source) =>
      uow.transaction(async (repos) => {
        if ((await repos.workflows.getForUpdate(workflowId)) === null) return missing(workflowId);
        const gone = await repos.workflowGitSources.remove(workflowId);
        if (gone !== null) {
          await recordAudit(repos.audit, source, {
            ...target(workflowId),
            action: 'git_unlinked',
            summary: { repository: gone.repository, path: gone.path, git_commit: gone.commitSha },
          });
        }
        return ok(null);
      }),
  };
}
