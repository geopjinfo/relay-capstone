import { createHash } from 'node:crypto';
import { isLaterEnvironment, type DiffChange, type Environment } from '@relay/contract';
import type {
  AuditRepository,
  ConnectionRepository,
  SecretRepository,
  UnitOfWork,
  WorkflowGitSourceRepository,
  WorkflowRepository,
} from '@relay/db';
import {
  definitionConnectionNames,
  definitionSecretNames,
  type WorkflowDefinition,
} from '@relay/engine';
import type { AuditSource } from '../lib/audit-source.js';
import { canonicalJson } from '../lib/canonical-json.js';
import { diffDefinitions } from '../lib/definition-diff.js';
import { decide, type Actor } from '../lib/permissions.js';
import type { SecurityEventSink } from '../observability/security-events.js';
import type { Logger } from '../observability/logger.js';
import { literalCredentials, withoutTriggerSecret } from '../lib/promotion-definition.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';
import type { PublishedWorkflow, WorkflowService } from './workflow-service.js';
import { workspaceOf, type WorkspaceRef } from '../tenancy/request-tenant.js';

export type EnvironmentName = Environment;

export interface PromotionRepositories {
  readonly workflows: Pick<WorkflowRepository, 'get' | 'getVersion'>;
  readonly audit: Pick<AuditRepository, 'append'>;
  readonly secrets: Pick<SecretRepository, 'currentVersions'>;
  readonly connections: Pick<ConnectionRepository, 'currentVersions'>;
  readonly gitSources: Pick<WorkflowGitSourceRepository, 'get'>;
}

/** A bundle as the target reads it, already parsed against the contract. */
export interface IncomingBundle {
  readonly environment: EnvironmentName;
  readonly workflowId: string;
  readonly version: number;
  readonly exportedBy: string;
  readonly definition: WorkflowDefinition;
  readonly definitionSha256: string;
  readonly secrets: readonly string[];
  readonly connections: readonly string[];
}

export interface NameCheck {
  readonly name: string;
  readonly present: boolean;
}

export interface PromotionPreviewView {
  readonly workflowId: string;
  readonly from: EnvironmentName;
  readonly to: EnvironmentName;
  readonly servingVersion: number | null;
  readonly changes: readonly DiffChange[];
  readonly secrets: readonly NameCheck[];
  readonly connections: readonly NameCheck[];
  readonly managedInGit: boolean;
  readonly needsWebhookSecret: boolean;
  readonly ready: boolean;
}

/** A published version ready to leave this deployment (REQ-590). */
export interface ExportedVersion {
  readonly environment: EnvironmentName;
  readonly workflowId: string;
  readonly version: number;
  readonly exportedAt: Date;
  readonly exportedBy: string;
  readonly definition: WorkflowDefinition;
  readonly definitionSha256: string;
  readonly secrets: readonly string[];
  readonly connections: readonly string[];
}

export interface PromotionService {
  environment(): EnvironmentName | null;
  exportVersion(
    workflowId: string,
    version: number,
    source: AuditSource,
  ): Promise<Result<ExportedVersion>>;
  preview(workflowId: string, bundle: IncomingBundle): Promise<Result<PromotionPreviewView>>;
  publish(
    workflowId: string,
    bundle: IncomingBundle,
    opts: {
      readonly expectedVersion: number | null;
      readonly webhookSecret: string | null;
      readonly actor: Actor | undefined;
      readonly log: Logger;
      readonly source: AuditSource;
      readonly clientIp: string;
    },
  ): Promise<Result<PublishedWorkflow>>;
}

/** The sha256 of a definition's canonical JSON, as a bundle carries it. */
export const promotedSha256 = (def: WorkflowDefinition): string =>
  createHash('sha256').update(canonicalJson(def)).digest('hex');

/** The secret and connection names a definition needs, the trigger's signing secret included. */
const neededNames = (def: WorkflowDefinition) => ({
  secrets: [
    ...new Set([
      ...definitionSecretNames(def),
      ...(def.trigger.signing_secret === undefined ? [] : [def.trigger.signing_secret]),
    ]),
  ].sort(),
  connections: [...definitionConnectionNames(def)].sort(),
});

/** Who acted, the way audit rows name them. */
const sourceLabel = (s: AuditSource): string =>
  s.actorId === null ? s.actorType : `${s.actorType}:${s.actorId}`;

/**
 * Promotion between deployments (REQ-590, D-1700). Each deployment serves one workspace (D1), so
 * a version moves as a bundle: the definition without its webhook secret, and the secret and
 * connection names it needs. Credentials held as values refuse the export.
 */
export function createPromotionService(deps: {
  readonly uow: UnitOfWork<PromotionRepositories>;
  readonly environment: EnvironmentName | null;
  readonly workflows: Pick<WorkflowService, 'promote'>;
  readonly workspaceId: WorkspaceRef;
  /** RELAY_GIT_WORKFLOWS: a linked workflow refuses the publish, so the preview says so. */
  readonly gitWorkflows: boolean;
  readonly events?: SecurityEventSink;
  readonly now?: () => Date;
}): PromotionService {
  const now = deps.now ?? (() => new Date());

  /** What makes a bundle unusable here whatever the workflow's state; null when it is fine. */
  const refusal = (workflowId: string, b: IncomingBundle) => {
    const here = deps.environment;
    if (here === null)
      return fail('environment_not_set', 'Set RELAY_ENVIRONMENT before taking a promotion');
    if (b.definition.id !== workflowId || b.workflowId !== workflowId)
      return fail('invalid_request', `The bundle is for ${b.definition.id}, not ${workflowId}`);
    const problems: { code: string; path: string; message: string }[] = [];
    if (promotedSha256(b.definition) !== b.definitionSha256)
      problems.push({
        code: 'promotion_refused',
        path: 'body.bundle.definition_sha256',
        message: 'The definition does not match its hash; export it again',
      });
    if (!isLaterEnvironment(b.environment, here))
      problems.push({
        code: 'promotion_refused',
        path: 'body.bundle.source.environment',
        message: `A promotion goes to a later environment; this is ${here}, the bundle is from ${b.environment}`,
      });
    for (const l of literalCredentials(b.definition))
      problems.push({
        code: 'promotion_refused',
        path: `body.bundle.definition.${l.path}`,
        message: l.message,
      });
    const first = problems[0];
    return first === undefined ? null : fail('promotion_refused', first.message, problems);
  };

  const names = async (
    repos: PromotionRepositories,
    b: IncomingBundle,
  ): Promise<{ secrets: NameCheck[]; connections: NameCheck[] }> => {
    // From the definition, which the hash covers; the bundle's own lists are only a convenience.
    const needed = neededNames(b.definition);
    const s = await repos.secrets.currentVersions(needed.secrets);
    const c = await repos.connections.currentVersions(needed.connections);
    return {
      secrets: needed.secrets.map((name) => ({ name, present: s.has(name) })),
      connections: needed.connections.map((name) => ({ name, present: c.has(name) })),
    };
  };

  return {
    environment: () => deps.environment,

    async exportVersion(workflowId, version, source) {
      const environment = deps.environment;
      if (environment === null)
        return fail('environment_not_set', 'Set RELAY_ENVIRONMENT before exporting a promotion');
      return deps.uow.transaction(async ({ workflows, audit }) => {
        if ((await workflows.get(workflowId)) === null)
          return fail('not_found', `Workflow ${workflowId} not found`);
        const v = await workflows.getVersion(workflowId, version);
        if (v === null)
          return fail('not_found', `Workflow ${workflowId} has no version ${String(version)}`);
        const literals = literalCredentials(v.definition);
        const first = literals[0];
        if (first !== undefined)
          return fail(
            'promotion_refused',
            first.message,
            literals.map((l) => ({ code: 'promotion_refused', ...l })),
          );
        const definition = withoutTriggerSecret(v.definition);
        const exported: ExportedVersion = {
          environment,
          workflowId,
          version,
          exportedAt: now(),
          exportedBy: sourceLabel(source),
          definition,
          definitionSha256: promotedSha256(definition),
          ...neededNames(definition),
        };
        // The audit names the version and hash; the definition is in the version history already.
        await recordAudit(audit, source, {
          area: 'workflows',
          targetType: 'workflow',
          targetId: workflowId,
          action: 'promotion_exported',
          summary: {
            version,
            environment,
            definition_sha256: exported.definitionSha256,
          },
        });
        return ok(exported);
      });
    },

    async preview(workflowId, bundle) {
      const refused = refusal(workflowId, bundle);
      if (refused !== null) return refused;
      const to = deps.environment;
      if (to === null) return fail('environment_not_set', 'Set RELAY_ENVIRONMENT');
      return deps.uow.transaction(async (repos) => {
        const wf = await repos.workflows.get(workflowId);
        const serving =
          wf?.publishedVersion == null
            ? null
            : await repos.workflows.getVersion(workflowId, wf.publishedVersion);
        // A new workflow diffs from an empty one, so every node shows as added.
        // The target's webhook secret stays put, so it must not show as removed.
        const before: WorkflowDefinition = serving
          ? withoutTriggerSecret(serving.definition)
          : {
              id: workflowId,
              name: '',
              trigger: { type: bundle.definition.trigger.type },
              entry: '',
              limits: { max_steps: 1 },
              nodes: [],
            };
        // Publish keeps the target's masking when the bundle carries none, so the diff does too.
        const kept = serving?.definition.redaction;
        const after: WorkflowDefinition =
          bundle.definition.redaction === undefined && kept !== undefined
            ? { ...bundle.definition, redaction: kept }
            : bundle.definition;
        const found = await names(repos, bundle);
        const managedInGit = deps.gitWorkflows && (await repos.gitSources.get(workflowId)) !== null;
        const needsWebhookSecret =
          bundle.definition.trigger.type === 'webhook' &&
          (wf === null || wf.definition.trigger.secret === undefined);
        const ready =
          [...found.secrets, ...found.connections].every((n) => n.present) && !managedInGit;
        return ok({
          workflowId,
          from: bundle.environment,
          to,
          servingVersion: serving?.version ?? null,
          changes: diffDefinitions(before, after),
          secrets: found.secrets,
          connections: found.connections,
          managedInGit,
          needsWebhookSecret,
          ready,
        });
      });
    },

    async publish(workflowId, bundle, opts) {
      // A promotion is a deploy decision made here: it needs someone who can decide approvals on
      // this workflow, besides workflows:publish on the route.
      if (opts.actor === undefined)
        return fail('forbidden', 'Publishing a promotion needs a platform actor');
      const action = 'approvals:decide';
      const verdict = decide(opts.actor, action, {
        workspaceId: workspaceOf(deps.workspaceId),
        workflowId,
      });
      if (!verdict.allowed) {
        deps.events?.record(
          { log: opts.log, ip: opts.clientIp },
          opts.actor.kind === 'api_key' ? 'api_key_forbidden' : 'session_forbidden',
          { reason: `${verdict.reason}:${action}` },
        );
        return fail(
          'forbidden',
          'Publishing a promotion needs someone who can decide approvals on this workflow',
        );
      }
      const refused = refusal(workflowId, bundle);
      if (refused !== null) return refused;
      const found = await deps.uow.transaction(async (repos) => ok(await names(repos, bundle)));
      if (!found.ok) return found;
      const missing = [
        ...found.value.secrets.filter((n) => !n.present).map((n) => ({ kind: 'secret', ...n })),
        ...found.value.connections
          .filter((n) => !n.present)
          .map((n) => ({ kind: 'connection', ...n })),
      ];
      const first = missing[0];
      if (first !== undefined)
        return fail(
          'promotion_refused',
          `This deployment has no ${first.kind} ${first.name}; add it before publishing`,
          missing.map((m) => ({
            code: 'promotion_refused',
            path: 'body.bundle.definition',
            message: `No ${m.kind} ${m.name} here`,
          })),
        );
      return deps.workflows.promote(bundle.definition, {
        expectedVersion: opts.expectedVersion,
        webhookSecret: opts.webhookSecret,
        log: opts.log,
        source: opts.source,
        actor: opts.actor,
        clientIp: opts.clientIp,
        audit: {
          from_environment: bundle.environment,
          to_environment: deps.environment,
          source_version: bundle.version,
          exported_by: bundle.exportedBy,
          definition_sha256: bundle.definitionSha256,
        },
      });
    },
  };
}
