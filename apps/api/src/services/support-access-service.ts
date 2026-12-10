import { randomUUID } from 'node:crypto';
import type {
  AuditRepository,
  RunRepository,
  RunSummary,
  SettingsRepository,
  StepRecord,
  SupportAccessLookup,
  SupportGrant,
  SupportGrantRepository,
  UnitOfWork,
  WorkflowRecord,
  WorkflowRepository,
} from '@relay/db';
export type { StepRecord, SupportGrant as SupportGrantRecord };
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import { runAsTenant } from '../tenancy/request-tenant.js';
import { recordAudit } from './audit.js';
import type { OperatorActor } from './operator-service.js';
import { fail, ok, type Result } from './result.js';

/** The owner's side: grants are made, listed and revoked in a workspace of the org. */
export interface SupportGrantRepos {
  readonly grants: SupportGrantRepository;
  readonly settings: Pick<SettingsRepository, 'orgAdminOf'>;
  readonly audit: Pick<AuditRepository, 'append'>;
}

/**
 * The operator's side, one workspace per transaction. Read methods only, so the operator can't
 * change tenant data through it; the audit row is the one write (D-2194).
 */
export interface SupportReadRepos {
  readonly grants: Pick<SupportGrantRepository, 'isActive'>;
  readonly audit: Pick<AuditRepository, 'append'>;
  readonly workflows: Pick<WorkflowRepository, 'listPage'>;
  readonly runs: Pick<RunRepository, 'listPage' | 'load'>;
  readonly steps: { listSummariesForRun(runId: string): Promise<readonly StepRecord[]> };
}

export type SupportRunRow = RunSummary & { readonly workspaceId: string };
export interface SupportRunView {
  readonly expiresAt: Date;
  readonly run: SupportRunRow;
  readonly steps: readonly StepRecord[];
}

export interface SupportAccessService {
  grant(hours: number, source: AuditSource): Promise<Result<SupportGrant>>;
  list(source: AuditSource): Promise<Result<readonly SupportGrant[]>>;
  revoke(grantId: string, source: AuditSource): Promise<Result<SupportGrant>>;
  workflows(
    orgId: string,
    actor: OperatorActor,
    log: Logger,
  ): Promise<
    Result<{ expiresAt: Date; workflows: readonly (WorkflowRecord & { workspaceId: string })[] }>
  >;
  runs(
    orgId: string,
    actor: OperatorActor,
    log: Logger,
  ): Promise<Result<{ expiresAt: Date; runs: readonly SupportRunRow[] }>>;
  run(
    orgId: string,
    workspaceId: string,
    runId: string,
    actor: OperatorActor,
    log: Logger,
  ): Promise<Result<SupportRunView>>;
}

/** The newest runs read per workspace, and the most workflows (D-2194). */
export const SUPPORT_PAGE = 50;

const NOT_FOUND = 'Not found';
const ADMIN_ONLY = 'Granting support access needs a signed-in organization owner or admin';

class Refused extends Error {}

export function createSupportAccessService(deps: {
  readonly uow: UnitOfWork<SupportGrantRepos>;
  readonly readUow: UnitOfWork<SupportReadRepos>;
  readonly lookup: SupportAccessLookup;
}): SupportAccessService {
  /** The caller's org when it is an owner or admin of it; a key or the demo token never is. */
  const adminOf = async (repos: SupportGrantRepos, source: AuditSource) =>
    source.actorType === 'user' && source.actorId !== null
      ? await repos.settings.orgAdminOf(source.actorId)
      : undefined;

  const audited = (
    source: AuditSource,
    action: string,
    g: SupportGrant,
    repos: SupportGrantRepos,
  ) =>
    recordAudit(repos.audit, source, {
      area: 'platform',
      action,
      targetType: 'support_grant',
      targetId: g.id,
      summary: { expires_at: g.expiresAt.toISOString() },
    });

  /**
   * Runs `read` in each listed workspace as that workspace, re-checking the grant and writing the
   * audit row in the same transaction; a grant ended since the lookup refuses the whole read.
   */
  async function inEach<T>(
    orgId: string,
    only: string | null,
    actor: OperatorActor,
    log: Logger,
    what: string,
    read: (repos: SupportReadRepos) => Promise<T | null>,
  ): Promise<Result<{ expiresAt: Date; found: { workspaceId: string; value: T }[] }>> {
    const access = await deps.lookup.activeFor(orgId);
    if (access === null) return fail('not_found', NOT_FOUND);
    const workspaces =
      only === null ? access.workspaceIds : access.workspaceIds.filter((w) => w === only);
    if (only !== null && workspaces.length === 0) return fail('not_found', NOT_FOUND);
    const found: { workspaceId: string; value: T }[] = [];
    try {
      for (const workspaceId of workspaces) {
        const res = await runAsTenant({ workspaceId }, () =>
          deps.readUow.transaction(async (repos) => {
            if (!(await repos.grants.isActive(access.grantId))) throw new Refused();
            const value = await read(repos);
            if (value === null) return { ok: false as const, value };
            await repos.audit.append({
              actorType: 'user',
              actorId: actor.userId,
              channel: actor.channel,
              area: 'platform',
              action: 'support_read',
              targetType: 'org',
              targetId: orgId,
              outcome: 'success',
              summary: { operator: true, grant_id: access.grantId, read: what },
              requestId: actor.requestId,
              traceId: null,
            });
            return { ok: true as const, value };
          }),
        );
        if (res.ok) found.push({ workspaceId, value: res.value });
      }
    } catch (err) {
      if (err instanceof Refused) return fail('not_found', NOT_FOUND);
      throw err;
    }
    log.info(
      { org_id: orgId, operator_id: actor.userId, grant_id: access.grantId, read: what },
      'operator read tenant data under support access',
    );
    return ok({ expiresAt: access.expiresAt, found });
  }

  return {
    async grant(hours, source) {
      return deps.uow.transaction(async (repos) => {
        if ((await adminOf(repos, source)) === undefined) return fail('forbidden', ADMIN_ONLY);
        const g = await repos.grants.create(`sgr_${randomUUID()}`, source.actorId ?? '', hours);
        await audited(source, 'support_access_granted', g, repos);
        return ok(g);
      });
    },
    async list(source) {
      return deps.uow.transaction(async (repos) => {
        if ((await adminOf(repos, source)) === undefined) return fail('forbidden', ADMIN_ONLY);
        return ok(await repos.grants.listActive());
      });
    },
    async revoke(grantId, source) {
      return deps.uow.transaction(async (repos) => {
        if ((await adminOf(repos, source)) === undefined) return fail('forbidden', ADMIN_ONLY);
        const g = await repos.grants.revoke(grantId, source.actorId ?? '');
        if (g === null) return fail('not_found', 'No such active support grant');
        await audited(source, 'support_access_revoked', g, repos);
        return ok(g);
      });
    },
    async workflows(orgId, actor, log) {
      const res = await inEach(
        orgId,
        null,
        actor,
        log,
        'workflows',
        async (repos) => (await repos.workflows.listPage({ limit: SUPPORT_PAGE })).workflows,
      );
      if (!res.ok) return res;
      return ok({
        expiresAt: res.value.expiresAt,
        workflows: res.value.found.flatMap(({ workspaceId, value }) =>
          value.map((w) => ({ ...w, workspaceId })),
        ),
      });
    },
    async runs(orgId, actor, log) {
      const res = await inEach(
        orgId,
        null,
        actor,
        log,
        'runs',
        async (repos) => (await repos.runs.listPage({ limit: SUPPORT_PAGE })).runs,
      );
      if (!res.ok) return res;
      return ok({
        expiresAt: res.value.expiresAt,
        runs: res.value.found
          .flatMap(({ workspaceId, value }) => value.map((r) => ({ ...r, workspaceId })))
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
      });
    },
    async run(orgId, workspaceId, runId, actor, log) {
      const res = await inEach(orgId, workspaceId, actor, log, 'run', async (repos) => {
        const run = await repos.runs.load(runId);
        if (run === null) return null;
        return { run, steps: await repos.steps.listSummariesForRun(runId) };
      });
      if (!res.ok) return res;
      const hit = res.value.found[0];
      if (hit === undefined) return fail('not_found', NOT_FOUND);
      const { run, steps } = hit.value;
      return ok({
        expiresAt: res.value.expiresAt,
        run: {
          workspaceId,
          id: run.id,
          workflowId: run.workflowId,
          workflowName: run.snapshot.name,
          status: run.status,
          triggerType: run.triggerType,
          error: run.error,
          createdAt: run.createdAt,
          startedAt: run.startedAt,
          finishedAt: run.finishedAt,
        },
        steps,
      });
    },
  };
}
