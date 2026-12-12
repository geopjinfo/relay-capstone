import {
  connectionsIn,
  idempotencyLabel,
  isCheckedFirst,
  isSendNode,
  REDACTED,
  stepIdempotency,
  type ErrorDetail,
  type IdempotencySupport,
} from '@relay/contract';
import type {
  PageKey,
  Repositories,
  ServingWorkflow,
  UnitOfWork,
  WorkflowRecord,
  WorkflowVersionRecord,
  WorkflowVersionSummary,
} from '@relay/db';
import {
  agentMcpConnections,
  approvalWitness,
  CheckCache,
  definitionPromptHashes,
  nextFireAfter,
  operationKey,
  pinnedOperationOf,
  retrieveKnowledgeBaseOf,
  lintDefinition,
  resolvePromptRefs,
  MAX_CODE_SOURCE_BYTES,
  typesOutsidePlan,
  validateDefinition,
  type Catalog,
  type CodeSourceProblem,
  type ExtensionCatalog,
  type LintFinding,
  type PinnedOperationRef,
  type PublishError,
  type PublishOperation,
  type PublishWarning,
  type McpConnectionView,
  type ValidateOptions,
  type WorkflowDefinition,
} from '@relay/engine';
import type { CodeLanguage } from '@relay/code-sandbox';
import type { AuditSource } from '../lib/audit-source.js';
import { canonicalJson } from '../lib/canonical-json.js';
import { definitionSha256 } from '../lib/definition-sha.js';
import { promptHash } from '../lib/prompt-hash.js';
import { decide, denialMessage, type Actor } from '../lib/permissions.js';
import { restoreRedacted } from '../lib/redact.js';
import type { Logger } from '../observability/logger.js';
import type { SecurityEventSink } from '../observability/security-events.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';
import { planAdmits, type PlanRepositories, type PlanWarning } from './plan-gate.js';
import { scheduleSpec } from '../lib/schedule-spec.js';
import { decodePageCursor, encodePageCursor } from '../lib/page-cursor.js';
import { workflowFacts, type WorkflowFacts } from '../lib/workflow-facts.js';
import { workspaceOf, type WorkspaceRef } from '../tenancy/request-tenant.js';

/** What controllers see of a stored workflow; they never import the db package. */
export type WorkflowView = WorkflowRecord;

/** What publish would answer, from the same validator over the same catalog (REQ-222). */
export interface ValidationWarningView extends PublishWarning {
  /** Approval warnings only: the shortest run, as node ids, that reaches the node (REQ-312). */
  readonly pathNodeIds?: readonly string[];
}

export interface ValidationView {
  readonly errors: readonly PublishError[];
  readonly warnings: readonly ValidationWarningView[];
  /** Advice publish never runs (REQ-573, D-382), so it never changes whether the definition is valid. */
  readonly lint: readonly LintFinding[];
}

export interface PublishedWorkflow {
  readonly workflow: WorkflowRecord;
  readonly warnings: readonly PublishWarning[];
}

export interface WorkflowPageView {
  readonly workflows: readonly WorkflowRecord[];
  /** Pass back as `cursor`; null on the last page. */
  readonly nextCursor: string | null;
}

/** A published workflow for discovery: its serving version and what it does (REQ-621). */
export interface DiscoveredView {
  readonly serving: ServingWorkflow;
  readonly facts: WorkflowFacts;
}

export interface DiscoveryPageView {
  readonly workflows: readonly DiscoveredView[];
  readonly nextCursor: string | null;
}

export interface VersionListView {
  readonly workflow: WorkflowRecord;
  /** True when the stored draft differs from the serving version, or nothing serves. */
  readonly draftChanged: boolean;
  readonly versions: readonly WorkflowVersionSummary[];
  readonly nextBefore: number | null;
}

export interface VersionView {
  readonly version: WorkflowVersionRecord;
  readonly serving: boolean;
}

/** A version number, or the stored draft. */
export type VersionRef = number | 'draft';

export interface DefinitionPair {
  readonly from: WorkflowDefinition;
  readonly to: WorkflowDefinition;
}

export interface WorkflowService {
  list(projectId?: string, withSubprojects?: boolean): Promise<Result<readonly WorkflowRecord[]>>;
  /** The keyset-paged list, newest first (REQ-225). */
  listPage(req: {
    readonly limit: number;
    readonly cursor?: string;
    readonly projectId?: string;
    readonly withSubprojects?: boolean;
  }): Promise<Result<WorkflowPageView>>;
  get(id: string): Promise<Result<WorkflowRecord>>;
  /** Published workflows as their serving versions define them, `listPage`'s order (REQ-621). */
  discover(req: {
    readonly limit: number;
    readonly cursor?: string;
  }): Promise<Result<DiscoveryPageView>>;
  /**
   * A draft holding the definition as sent; validation waits for publish (D-093). `afterCreate`
   * runs in the same transaction, and a failure it returns rolls the draft back too.
   */
  create(
    definition: WorkflowDefinition,
    log: Logger,
    source: AuditSource,
    afterCreate?: AfterCreate,
  ): Promise<Result<CreatedWorkflow>>;
  /**
   * Replaces the definition. A published workflow moves back to draft (D-024), or with live edit
   * on keeps serving its published version while the draft changes (REQ-220).
   */
  update(
    id: string,
    definition: WorkflowDefinition,
    log: Logger,
    source: AuditSource,
  ): Promise<Result<WorkflowRecord>>;
  /**
   * The one publish path: validates the stored draft and freezes it as the next version (REQ-220).
   * Rollback (REQ-221) and audit (REQ-215) go through here too.
   */
  publish(
    id: string,
    log: Logger,
    source: AuditSource,
    actor: Actor | undefined,
    clientIp: string,
  ): Promise<Result<PublishedWorkflow>>;
  /** A workflow's versions, newest first (REQ-221). */
  listVersions(
    id: string,
    page: { readonly limit: number; readonly before?: number },
  ): Promise<Result<VersionListView>>;
  getVersion(id: string, version: number): Promise<Result<VersionView>>;
  /** The two definitions a diff compares, read in one transaction (REQ-221). */
  diffPair(id: string, from: VersionRef, to: VersionRef): Promise<Result<DefinitionPair>>;
  /**
   * Makes an older version's definition the draft and publishes it through the same path as
   * publish, so it serves as the next version (REQ-221). A pending draft is replaced.
   */
  rollback(
    id: string,
    version: number,
    log: Logger,
    source: AuditSource,
    actor: Actor | undefined,
    clientIp: string,
  ): Promise<Result<PublishedWorkflow>>;
  /** Publish's checks on a definition that isn't stored; no transaction, no write (REQ-222). */
  validate(definition: WorkflowDefinition): Promise<ValidationView>;
  /**
   * Publishes a promoted definition (REQ-590): creates the workflow or replaces its draft, then
   * runs the one publish path, all in one transaction. Refused as workflow_changed unless the
   * serving version is still `expectedVersion` (null: no workflow yet). A webhook trigger keeps
   * the stored secret unless `webhookSecret` is given; a new webhook workflow needs one.
   */
  promote(
    definition: WorkflowDefinition,
    opts: {
      readonly expectedVersion: number | null;
      readonly webhookSecret: string | null;
      readonly log: Logger;
      readonly source: AuditSource;
      readonly actor: Actor | undefined;
      readonly clientIp: string;
      /** Recorded as promotion_published in the same transaction, after the publish. */
      readonly audit: Readonly<Record<string, unknown>>;
    },
  ): Promise<Result<PublishedWorkflow>>;
}

/** Each check starts a sandbox thread (about 60 ms, E-020), so one publish runs at most these. */
export const MAX_CODE_CHECKS = 25;

// Publish's pre-read of the stored definition failed, as distinct from finding none.
const UNREAD = Symbol('unread');
/** Pinned operations one publish reads before its transaction (REQ-494, D-1517). */
const MAX_OPERATION_READS = 30;
// The same 1 MiB the request body allows, so a frozen version is never bigger than a sent one.
const MAX_FROZEN_BYTES = 1_048_576;
// Compiled checks shared by every publish; two per pin, so one publish's all fit (issue #466).
const operationChecks = new CheckCache(2 * MAX_OPERATION_READS + 4);
type StoredDefinition = WorkflowDefinition | null | typeof UNREAD;

// The audit summary names the workflow and its status, never the definition (REQ-215).
const target = (wf: WorkflowRecord) =>
  ({ area: 'workflows', targetType: 'workflow', targetId: wf.id }) as const;

const notFound = (id: string) => fail('not_found', `Workflow ${id} not found`);
const noVersion = (id: string, version: number) =>
  fail('not_found', `Workflow ${id} has no version ${String(version)}`);
const placeholder = (path: string, reason: string) =>
  fail('invalid_request', `${path} is the redaction placeholder: ${reason}`, [
    {
      code: 'invalid_request',
      path,
      message: `[Redacted] here keeps a stored value only; ${reason}`,
    },
  ]);

/**
 * A workflow managed in Git takes definition writes only from a Git deploy, one that names its
 * commit (REQ-504, D-GIT). The header is a guard against drift, not a credential: whoever holds
 * the scope can still send it, as they could still detach the link.
 */
async function managedInGit(
  repos: Pick<Repositories, 'workflowGitSources'>,
  id: string,
  source: AuditSource,
): Promise<Result<never> | undefined> {
  if (source.gitCommit !== undefined) return undefined;
  const link = await repos.workflowGitSources.get(id);
  if (link === null) return undefined;
  return fail(
    'workflow_managed_in_git',
    `Workflow ${id} is managed in Git at ${link.repository} (${link.path}); change the file ` +
      'and deploy it, or detach it from Git first',
  );
}

/** The commit a Git deploy named, and its pull request, for the audit summary (REQ-504, REQ-506). */
const commitOf = (gitWorkflows: boolean, source: AuditSource) =>
  gitWorkflows && source.gitCommit !== undefined
    ? {
        git_commit: source.gitCommit,
        ...(source.gitPullRequest === undefined ? {} : { git_pull_request: source.gitPullRequest }),
      }
    : {};

/** What a new version records of the Git deploy that published it (REQ-506). */
const versionGitOf = (gitWorkflows: boolean, source: AuditSource) =>
  gitWorkflows && source.gitCommit !== undefined
    ? { commit: source.gitCommit, pullRequest: source.gitPullRequest ?? null }
    : undefined;

/**
 * PUT /workflows/{id}'s write inside the caller's transaction, so a builder draft commit
 * (REQ-314) goes through the same D-024 rule, secret restore and audit. Locks the workflow row.
 */
export async function updateDefinitionIn(
  repos: Pick<Repositories, 'workflows' | 'audit' | 'workflowGitSources'>,
  id: string,
  definition: WorkflowDefinition,
  opts: {
    readonly liveEdit: boolean;
    readonly log: Logger;
    readonly source: AuditSource;
    /** RELAY_GIT_WORKFLOWS (REQ-504): a workflow managed in Git refuses edits from elsewhere. */
    readonly gitWorkflows?: boolean;
    /** The builder draft's last writer, when a commit brings a draft in (REQ-591). */
    readonly draftBy?: string | null;
  },
): Promise<Result<WorkflowRecord>> {
  // A definition read back from a GET keeps its stored secrets where it says [Redacted].
  // Locked, so a concurrent rotation can't land between this read and the write and then
  // be overwritten with the old secret this request kept.
  const stored = await repos.workflows.getForUpdate(id);
  if (stored === null) return notFound(id);
  const gitWorkflows = opts.gitWorkflows === true;
  if (gitWorkflows) {
    const refused = await managedInGit(repos, id, opts.source);
    if (refused !== undefined) return refused;
  }
  const restored = restoreRedacted(definition, stored.definition);
  if (!restored.ok) return placeholder(restored.path, restored.reason);
  // An edit that leaves the block out keeps the stored masking, so a client that doesn't know the
  // field can't silently turn it off; sending `{}` is how it is cleared (REQ-571).
  const kept = stored.definition.redaction;
  const next =
    restored.definition.redaction === undefined && kept !== undefined
      ? { ...restored.definition, redaction: kept }
      : restored.definition;
  const res = await repos.workflows.update(id, next, {
    keepPublished: opts.liveEdit,
  });
  if (res.kind === 'not_found') return notFound(id);
  await recordAudit(repos.audit, opts.source, {
    ...target(res.workflow),
    action: 'updated',
    summary: {
      before: { name: stored.name, status: stored.status },
      after: { name: res.workflow.name, status: res.workflow.status },
      ...commitOf(gitWorkflows, opts.source),
      ...(opts.draftBy === undefined || opts.draftBy === null ? {} : { draft_by: opts.draftBy }),
    },
  });
  opts.log.info({ workflow_id: id }, 'workflow updated');
  return ok(res.workflow);
}

// Its own list name, so a GET /workflows cursor (which can point at a draft) isn't accepted here.
const DISCOVERY_LIST = 'workflow-discovery';

/**
 * REQ-481: a send whose target may act twice, with no check-first lookup in front of it. Lint, so
 * it never blocks a publish; after the engine's own findings, since it reads connections.
 */
export function unprotectedSends(
  definition: WorkflowDefinition,
  declared: ReadonlyMap<string, IdempotencySupport>,
): LintFinding[] {
  return definition.nodes.flatMap((node, index) => {
    if (!isSendNode(node)) return [];
    const badge = stepIdempotency(node, declared);
    if (badge === null || badge.support === 'honoured') return [];
    if (isCheckedFirst(definition, node.id)) return [];
    return [
      {
        code: 'unprotected_send' as const,
        path: `nodes.${String(index)}`,
        nodeId: node.id,
        message: `${idempotencyLabel(badge.support)}: the target may act twice if this step is sent again, and no lookup checks first; add a GET lookup and a condition in front of it (check-before-send)`,
      },
    ];
  });
}

/** Work done in a new draft's own transaction (REQ-346 tags an example there). */
export type AfterCreate = (repos: Repositories, workflow: WorkflowRecord) => Promise<Result<void>>;

/** A new workflow, with the plan warning when it leaves the org at 80% or more (REQ-752). */
export type CreatedWorkflow = WorkflowRecord & { readonly planWarning?: PlanWarning };

/** The first node whose extension type the org's plan leaves out, as a publish refusal. */
async function typesOutsideOrgPlanOf(
  repos: Pick<Repositories, 'orgPlans'>,
  definition: WorkflowDefinition,
  extension: ExtensionCatalog | null | undefined,
): Promise<Result<never> | undefined> {
  if (extension === null || extension === undefined) return undefined;
  const types = definition.nodes.map((n) => n.type);
  const extensionTypes = new Set(extension.nodeTypes);
  // Only a definition with an extension step reads the plan at all.
  if (!types.some((t) => extensionTypes.has(t))) return undefined;
  const allowed = await repos.orgPlans.extensionNodes();
  const [first] = typesOutsidePlan(types, extensionTypes, allowed);
  if (first === undefined) return undefined;
  const index = definition.nodes.findIndex((n) => n.type === first);
  const nodeId = definition.nodes[index]?.id ?? first;
  return fail(
    'invalid_node_type',
    `Node ${nodeId} is a ${first} step, which is not part of this organization's plan`,
    [
      {
        code: 'invalid_node_type',
        path: `nodes.${String(index)}.type`,
        message: `${first} steps are not part of this organization's plan`,
      },
    ],
  );
}

export function createWorkflowService(deps: {
  /** `plans` and `planUsage` are read only with `planLimits` set. */
  readonly uow: UnitOfWork<Repositories & PlanRepositories>;
  /** Multi mode (REQ-752, D-2183): a new workflow counts against the org plan's workflows. */
  readonly planLimits?: true;
  readonly workspaceId: WorkspaceRef;
  readonly catalog: Catalog;
  readonly events?: SecurityEventSink;
  /** `toWorkflowPageKey` from the db package: checks a decoded cursor's parts, null if forged. */
  readonly pageKey: (createdAt: string, id: string) => PageKey | null;
  /** RELAY_SECRETS: publish checks `{"$secret": ...}` references (REQ-223) and allows signing (REQ-224). */
  readonly secrets?: boolean;
  /** RELAY_CONNECTIONS: publish checks `{"$connection": ...}` references (REQ-460). */
  readonly connections?: boolean;
  /** RELAY_TRIGGER_IDEMPOTENCY: a signed webhook may dedupe on `webhook-id` (REQ-224). */
  readonly webhookDedupe?: boolean;
  /** RELAY_LIVE_EDIT (REQ-220); off keeps D-024. */
  readonly liveEdit?: boolean;
  /**
   * RELAY_PROMPT_REGISTRY (REQ-282): an ai or agent prompt may be `{"$prompt": "<sha256>"}`, and
   * publish freezes the text it names into the version, so a run never reads the registry.
   */
  readonly promptRegistry?: boolean;
  /** RELAY_GIT_WORKFLOWS (REQ-504): workflows managed in Git refuse edits that name no commit. */
  readonly gitWorkflows?: boolean;
  /**
   * RELAY_DRAFT_REVIEW (REQ-591): whether publish_requires_review is on now. Unset never asks.
   */
  readonly requireReview?: () => Promise<boolean>;
  /** RELAY_WORKFLOW_USAGE: publish accepts a usage block (REQ-620). */
  readonly workflowUsage?: boolean;
  /** RELAY_SCHEDULES: publish checks schedule settings and keeps the schedule row in step (REQ-233). */
  readonly schedules?: boolean;
  /** RELAY_ENFORCE_LIMITS: publish stops warning about the limits it enforces (REQ-234). */
  readonly enforceLimits?: boolean;
  /** RELAY_PRIORITY: a trigger may set `priority` (REQ-265). */
  readonly priority?: boolean;
  /** RELAY_CONCURRENCY_KEYS: a trigger may set `concurrency` (REQ-264). */
  readonly concurrencyKeys?: boolean;
  /** RELAY_THROTTLE_KEYS: a trigger may set `throttle` (REQ-266). */
  readonly throttleKeys?: boolean;
  /** RELAY_FAILURE_ROUTING: the `on_failure` trigger and field (REQ-238). */
  readonly failureRouting?: boolean;
  /** RELAY_AI_INPUT_GUARD: a definition may carry a `guards` block (REQ-499). */
  readonly aiInputGuard?: boolean;
  /** RELAY_AGENT_NODE: the extension's `agent` node may be published (REQ-286). */
  readonly agentNode?: boolean;
  /**
   * RELAY_MCP_CLIENT: an agent's tool may call an MCP tool, and publish reads each connection those
   * tools name, before its transaction, to refuse one that can't serve them (REQ-470).
   */
  readonly mcpConnections?: (
    names: readonly string[],
  ) => Promise<Readonly<Record<string, McpConnectionView | null>>>;
  /**
   * False under the graded profile: a `guards` block is refused as the unknown key v1 saw it, so
   * the graded contract, codes included, stays v1's (REQ-085, REQ-499).
   */
  readonly guardsField?: boolean;
  /** RELAY_PROVIDER_CONNECTIONS: a definition may carry an `ai_routes` block (REQ-416). */
  readonly aiRoutes?: boolean;
  /** RELAY_AI_CACHE: a definition may set `ai_cache` (REQ-422). */
  readonly aiCache?: boolean;
  /**
   * Masking a new workflow gets when its definition has no `redaction` block of its own; production
   * sets the built-in patterns (REQ-571). An explicit block, even an empty one, is kept as sent.
   */
  readonly defaultRedaction?: { readonly patterns: readonly string[] } | undefined;
  /**
   * Multi mode only (REQ-705, D-2009): picks a new workflow's id, and the id the client sent is
   * kept as its slug, unique in the workspace. Absent, the client's id is the workflow's id.
   */
  readonly newWorkflowId?: () => string;
  /**
   * False under the graded profile: a `redaction` block is refused as the unknown key v1 saw it,
   * so the graded contract, codes included, stays v1's (REQ-085, REQ-571).
   */
  readonly redaction?: boolean;
  /** Output field names per node type from the catalog (REQ-311), for lint's field check (REQ-312). */
  readonly outputFields?: ReadonlyMap<string, readonly string[]>;
  /**
   * Connections' declared idempotency support (REQ-480), for the send lint (REQ-481); left out
   * where connections are off, so a step's badge comes from its type or vendor alone.
   */
  readonly declarations?: () => Promise<ReadonlyMap<string, IdempotencySupport>>;
  /** RELAY_EXT_CATALOG: publish accepts the extension's node types, such as `code` (REQ-497). */
  readonly extension?: ExtensionCatalog | null;
  /**
   * Compiles a code step's source in the sandbox without running it (REQ-497, D-957): null when
   * it compiles, else the reason. Present with the extension.
   */
  readonly codeCheck?: (source: string, language: CodeLanguage) => Promise<string | null>;
  /**
   * RELAY_OPENAPI_IMPORT: reads the operations call_operation nodes pin, by `operationKey`, null
   * for one the workspace doesn't have (REQ-494, D-1517). Publish checks each one it read.
   */
  readonly operationReads?: (
    pins: readonly PinnedOperationRef[],
  ) => Promise<ReadonlyMap<string, PublishOperation | null>>;
  /**
   * RELAY_KNOWLEDGE_BASE: whether each knowledge base retrieve nodes name exists in the
   * workspace (REQ-475, D-1665). Publish refuses a missing one.
   */
  readonly knowledgeBaseReads?: (names: readonly string[]) => Promise<ReadonlyMap<string, boolean>>;
  /** The compiled-check cache publishes share; the process-wide one unless a test passes its own. */
  readonly operationCheckCache?: CheckCache;
}): WorkflowService {
  const { uow, catalog } = deps;
  const guardsRefused = (definition: WorkflowDefinition) =>
    deps.guardsField === false && definition.guards !== undefined
      ? fail('invalid_request', 'guards is accepted under the production profile only', [
          {
            code: 'invalid_request',
            path: 'body.guards',
            message: 'not accepted under the graded profile',
          },
        ])
      : undefined;
  // Graded never takes ai_routes (REQ-416) or ai_cache (REQ-422): refused as v1 refused any
  // unknown key.
  const aiRoutesRefused = (definition: WorkflowDefinition) =>
    deps.guardsField === false && definition.ai_routes !== undefined
      ? fail('invalid_request', 'ai_routes is accepted under the production profile only', [
          {
            code: 'invalid_request',
            path: 'body.ai_routes',
            message: 'not accepted under the graded profile',
          },
        ])
      : deps.guardsField === false && definition.ai_cache !== undefined
        ? fail('invalid_request', 'ai_cache is accepted under the production profile only', [
            {
              code: 'invalid_request',
              path: 'body.ai_cache',
              message: 'not accepted under the graded profile',
            },
          ])
        : undefined;

  const redactionRefused = (definition: WorkflowDefinition) =>
    deps.redaction === false && definition.redaction !== undefined
      ? fail('invalid_request', 'redaction is accepted under the production profile only', [
          {
            code: 'invalid_request',
            path: 'body.redaction',
            message: 'not accepted under the graded profile',
          },
        ])
      : aiRoutesRefused(definition);

  // Publish's warning says a node is reachable without its approval; the builder also needs
  // the run that does it, so the canvas can light that path (REQ-312).
  const withWitness = (def: WorkflowDefinition, w: PublishWarning): ValidationWarningView => {
    if (w.code !== 'approval_path_missing' && w.code !== 'approval_already_used') return w;
    const index = /^nodes\.(\d+)$/.exec(w.path)?.[1];
    if (index === undefined) return w;
    const path = approvalWitness(def, catalog, w.code, Number(index));
    return path === null ? w : { ...w, pathNodeIds: path };
  };
  const options: ValidateOptions = {
    secrets: deps.secrets === true,
    connections: deps.connections === true,
    httpRequestParams: deps.connections === true,
    webhookDedupe: deps.webhookDedupe === true,
    schedules: deps.schedules === true,
    workflowUsage: deps.workflowUsage === true,
    priority: deps.priority === true,
    concurrencyKeys: deps.concurrencyKeys === true,
    throttleKeys: deps.throttleKeys === true,
    failureRouting: deps.failureRouting === true,
    aiInputGuard: deps.aiInputGuard === true,
    aiRoutes: deps.aiRoutes === true,
    aiCache: deps.aiCache === true,
    agentNode: deps.agentNode === true,
    mcpTools: deps.mcpConnections !== undefined,
    // The worker caps AI tokens and the api's limits sweeper ends runs past their timeout.
    enforcedLimits: deps.enforceLimits === true ? ['max_ai_tokens', 'timeout_seconds'] : [],
    extension: deps.extension ?? null,
  };

  /**
   * Publish's options for `def`: code steps compiled (D-957), agent MCP connections read
   * (REQ-286) and pinned operations read with their checks compiled (D-1517), all here, before
   * any transaction, so publish then only looks the results up.
   */
  const optionsFor = async (def: StoredDefinition): Promise<ValidateOptions> => {
    const base = await codeOptionsFor(def);
    const withKb = await knowledgeOptionsFor(def, base);
    const withMcp = await mcpOptionsFor(def, withKb);
    const reads = deps.operationReads;
    if (reads === undefined || def === UNREAD || def === null) return withMcp;
    const pins = new Map<string, PinnedOperationRef>();
    for (const node of def.nodes) {
      const pin = pinnedOperationOf(node);
      if (pin === null) continue;
      // Bounded, so one publish can't read a workspace's whole catalog; the rest run unchecked.
      if (pins.size >= MAX_OPERATION_READS) break;
      pins.set(operationKey(pin.integration, pin.version, pin.operation), pin);
    }
    if (pins.size === 0) return withMcp;
    const operations = await reads([...pins.values()]);
    // Compile here, outside publish's transaction: a large check takes most of a second (#466).
    // Validation gets this publish's own compiled set, so another publish evicting them from the
    // shared cache meanwhile can't make it compile inside the transaction (#538).
    const checks: unknown[] = [];
    for (const op of operations.values()) {
      if (op !== null) checks.push(op.paramsCheck, op.outputCheck);
    }
    const shared = deps.operationCheckCache ?? operationChecks;
    return { ...withMcp, operations, operationChecks: shared.pin(checks) };
  };

  /** The knowledge bases retrieve nodes name, read before publish's transaction (REQ-475). */
  const knowledgeOptionsFor = async (
    def: StoredDefinition,
    base: ValidateOptions,
  ): Promise<ValidateOptions> => {
    const reads = deps.knowledgeBaseReads;
    if (reads === undefined || def === UNREAD || def === null) return base;
    const names = new Set<string>();
    for (const node of def.nodes) {
      const kb = retrieveKnowledgeBaseOf(node);
      if (kb !== null) names.add(kb);
    }
    if (names.size === 0) return base;
    return { ...base, knowledgeBases: await reads([...names]) };
  };

  /** The MCP connections agent nodes name, read before publish's transaction (REQ-286). */
  const mcpOptionsFor = async (
    def: StoredDefinition,
    base: ValidateOptions,
  ): Promise<ValidateOptions> => {
    const read = deps.mcpConnections;
    // Not stored: publish answers not found. Unread: publish can't know the names, so it refuses.
    if (read === undefined || def === null) return base;
    if (def === UNREAD) return { ...base, mcpConnections: 'unread' };
    const names = [
      ...new Set(
        def.nodes.flatMap((n) => (n.type === 'agent' ? agentMcpConnections(n.params ?? {}) : [])),
      ),
    ];
    return names.length === 0 ? base : { ...base, mcpConnections: await read(names) };
  };

  const codeOptionsFor = async (def: StoredDefinition): Promise<ValidateOptions> => {
    const check = deps.codeCheck;
    if (check === undefined || deps.extension === null || deps.extension === undefined) {
      return options;
    }
    // Publish couldn't read the draft, so nothing was compiled: say so rather than blame the code.
    if (def === UNREAD) {
      return {
        ...options,
        codeSyntax: () => ({
          kind: 'unchecked',
          message:
            'the code check could not read the workflow, so this source was not compiled; try again',
        }),
      };
    }
    const results = new Map<string, CodeSourceProblem | null>();
    const key = (source: string, language: string) => `${language}\u0000${source}`;
    // With no stored definition yet (one created meanwhile), the lookup below refuses every source.
    for (const node of def?.nodes ?? []) {
      if (node.type !== 'code') continue;
      const source = node.params?.['source'];
      const language = node.params?.['language'];
      if (typeof source !== 'string' || (language !== 'javascript' && language !== 'typescript'))
        continue; // the param checks report these
      if (Buffer.byteLength(source, 'utf8') > MAX_CODE_SOURCE_BYTES) continue; // refused by size
      const k = key(source, language);
      if (results.has(k)) continue;
      // One at a time, and a bounded number, so one request can't hold the api for long.
      if (results.size >= MAX_CODE_CHECKS) {
        results.set(k, {
          kind: 'unchecked',
          message: `a workflow can have at most ${String(MAX_CODE_CHECKS)} distinct code step sources; this one was not compiled`,
        });
        continue;
      }
      const problem = await check(source, language);
      results.set(k, problem === null ? null : { kind: 'syntax', message: problem });
    }
    return {
      ...options,
      // A miss means the draft changed between the check and publish's own read.
      codeSyntax: (source, language) => {
        const found = results.get(key(source, language));
        return found === undefined
          ? { kind: 'unchecked', message: 'the draft changed while it was checked; publish again' }
          : found;
      },
    };
  };

  /** A stored definition for `optionsFor`; skipped when it has no code checks, MCP or operation reads. */
  const definitionFor = async (
    read: (repos: Repositories) => Promise<WorkflowDefinition | null>,
    log: Logger,
  ): Promise<StoredDefinition> => {
    if (
      deps.codeCheck === undefined &&
      deps.mcpConnections === undefined &&
      deps.operationReads === undefined
    )
      return null;
    try {
      const res = await uow.transaction(async (repos) => ok(await read(repos)));
      return res.ok ? res.value : UNREAD;
    } catch (err) {
      // Publish's own transaction then runs, and fails loudly if the database is really down.
      log.warn({ err }, 'publish checks could not read the workflow');
      return UNREAD;
    }
  };

  /**
   * Publish keeps the schedule row in step with what now serves (REQ-233, D-325): a schedule
   * trigger upserts it, with the next occurrence after the database's now; any other trigger
   * removes it. A pause survives a republish.
   */
  const syncSchedule = async (
    repos: Repositories,
    id: string,
    definition: WorkflowDefinition,
    /** The workflow was a draft until this publish: draft-time occurrences never fire. */
    restart: boolean,
  ): Promise<Result<never> | undefined> => {
    const t = definition.trigger;
    if (t.type !== 'schedule' || t.cron === undefined) {
      await repos.schedules.remove(id);
      return undefined;
    }
    const spec = scheduleSpec({ ...t, cron: t.cron });
    const now = await repos.schedules.now();
    const next = nextFireAfter(spec.cron, spec.timezone, now);
    // A cron like `0 0 30 2 *` compiles but never fires; refuse it paused or not (D-2979).
    if (next === null) {
      const message = `cron "${spec.cron}" never fires`;
      return fail('invalid_cron', message, [
        { code: 'invalid_cron', path: 'trigger.cron', message },
      ]);
    }
    await repos.schedules.upsert(id, spec, next, restart);
    return undefined;
  };

  /** A workflows cursor's key: undefined with no cursor, null for one this api didn't issue. */
  const afterKey = (cursor: string | undefined): PageKey | undefined | null => {
    if (cursor === undefined) return undefined;
    const parts = decodePageCursor(DISCOVERY_LIST, 2, cursor);
    return parts === null ? null : deps.pageKey(parts[0] ?? '', parts[1] ?? '');
  };

  /** Freezes `definition` with the texts read for its hashes, and caps the result (REQ-282). */
  const freezeWith = (
    definition: WorkflowDefinition,
    stored: ReadonlyMap<string, string>,
  ): Result<WorkflowDefinition> => {
    // Trust no stored pair: a text filed under a hash it doesn't hash to resolves as unknown.
    const bodies = new Map([...stored].filter(([hash, body]) => promptHash(body) === hash));
    const res = resolvePromptRefs(definition, bodies);
    if (!res.ok) {
      const [first] = res.problems;
      return fail(
        'invalid_prompt_ref',
        first?.message ?? 'a prompt reference could not be resolved',
        res.problems.map((p) => ({ code: 'invalid_prompt_ref', path: p.path, message: p.message })),
      );
    }
    // Each reference can grow by 32 KiB, so the body limit no longer bounds what gets frozen.
    if (Buffer.byteLength(JSON.stringify(res.definition), 'utf8') > MAX_FROZEN_BYTES) {
      const message = 'With its prompts frozen in, the definition is over 1 MiB';
      return fail('invalid_prompt_ref', message, [
        { code: 'invalid_prompt_ref', path: 'nodes', message },
      ]);
    }
    return ok(res.definition);
  };

  /**
   * The definition with each prompt reference replaced by its text, read in the caller's
   * transaction (REQ-282). With the registry off it is the definition as stored, and a reference
   * meets the catalog's check as the object it is.
   */
  const freezePrompts = async (
    repos: Pick<Repositories, 'prompts'>,
    definition: WorkflowDefinition,
  ): Promise<Result<WorkflowDefinition>> => {
    if (deps.promptRegistry !== true) return ok(definition);
    const hashes = definitionPromptHashes(definition);
    const stored =
      hashes.length === 0 ? new Map<string, string>() : await repos.prompts.bodiesByHash(hashes);
    return freezeWith(definition, stored);
  };

  /**
   * The one publish path (REQ-220): validates the stored draft and freezes it as the next
   * version, inside the caller's transaction. Publish and rollback (REQ-221) both come here, and
   * audit (REQ-215) hooks in here.
   */
  const publishIn = async (
    repos: Repositories,
    id: string,
    log: Logger,
    source: AuditSource,
    actor: Actor | undefined,
    clientIp: string,
    /** From `optionsFor`, read before the transaction. */
    checks: ValidateOptions,
    /** publish_requires_review, read before the transaction; rollback passes false. */
    reviewNeeded: boolean,
    /** Set for a rollback: the version whose definition this publishes again. */
    fromVersion?: number,
  ): Promise<Result<PublishedWorkflow>> => {
    const wf = await repos.workflows.get(id);
    if (wf === null) return notFound(id);
    const frozen = await freezePrompts(repos, wf.definition);
    if (!frozen.ok) return frozen;
    const checked = validateDefinition(frozen.value, catalog, checks);
    if (!checked.ok) {
      const [first] = checked.errors;
      const details: ErrorDetail[] = checked.errors.map((e) => ({ ...e }));
      return fail(first.code, first.message, details);
    }
    // The org's plan may leave extension types out (REQ-765); refuse here, not at the step.
    const outside = await typesOutsideOrgPlanOf(repos, frozen.value, deps.extension);
    if (outside !== undefined) return outside;
    // Git deploys ask too: Relay-Git-Commit is an unverified drift guard, not proof of a review.
    if (
      reviewNeeded &&
      !(await repos.workflowReviews.approvedFor(id, definitionSha256(wf.definition)))
    ) {
      return fail(
        'review_required',
        `Workflow ${id} needs an approved review of this exact draft before it can be published; request one and ask another member to approve it`,
      );
    }
    const handler = wf.definition.on_failure;
    if (handler !== undefined) {
      if (actor === undefined)
        return fail('forbidden', 'Failure handler binding needs a platform actor');
      const action = 'runs:trigger';
      const verdict = decide(actor, action, {
        workspaceId: workspaceOf(deps.workspaceId),
        workflowId: handler.workflow_id,
      });
      if (!verdict.allowed) {
        deps.events?.record(
          { log, ip: clientIp },
          actor.kind === 'api_key' ? 'api_key_forbidden' : 'session_forbidden',
          { reason: `${verdict.reason}:${action}` },
        );
        return fail('forbidden', denialMessage(verdict, action));
      }
    }
    // The draft keeps its references; the version holds the text they named (REQ-282). A rollback
    // restores an old definition; only a publish of the file records the deploy.
    const res = await repos.workflows.publish(
      id,
      wf.definition,
      frozen.value,
      fromVersion === undefined ? versionGitOf(deps.gitWorkflows === true, source) : undefined,
    );
    if (res.kind === 'not_found') return notFound(id);
    if (res.kind === 'changed') {
      return fail('workflow_changed', `Workflow ${id} changed while publishing; publish again`);
    }
    // After publish took the workflow row's lock, so a link set meanwhile is seen; a refusal
    // rolls the publish back with the transaction.
    if (deps.gitWorkflows === true) {
      const refused = await managedInGit(repos, id, source);
      if (refused !== undefined) return refused;
    }
    if (options.schedules) {
      const unfit = await syncSchedule(repos, id, wf.definition, wf.status !== 'published');
      if (unfit !== undefined) return unfit;
    }
    // Last, after the workflow's row lock; the summary names versions, never the definition.
    await recordAudit(repos.audit, source, {
      ...target(res.workflow),
      action: fromVersion === undefined ? 'published' : 'rolled_back',
      summary: {
        before: { status: wf.status, version: wf.publishedVersion },
        after: { status: res.workflow.status, version: res.workflow.publishedVersion },
        new_version: res.newVersion,
        warnings: checked.warnings.length,
        ...(fromVersion === undefined ? {} : { from_version: fromVersion }),
        ...commitOf(deps.gitWorkflows === true, source),
      },
    });
    log.info(
      {
        workflow_id: id,
        version: res.workflow.publishedVersion,
        new_version: res.newVersion,
        warnings: checked.warnings.length,
      },
      'workflow published',
    );
    return ok({ workflow: res.workflow, warnings: checked.warnings });
  };

  return {
    list: (projectId, withSubprojects) =>
      uow.transaction(async (repos) => ok(await repos.workflows.list(projectId, withSubprojects))),

    async discover(req) {
      const after = afterKey(req.cursor);
      if (after === null) return fail('invalid_request', 'cursor is not one this api issued');
      const query = { limit: req.limit, ...(after === undefined ? {} : { after }) };
      return uow.transaction(async (repos) => {
        const page = await repos.workflows.listServingPage(query);
        return ok({
          workflows: page.workflows.map((serving) => ({
            serving,
            facts: workflowFacts(serving.definition, catalog),
          })),
          nextCursor:
            page.next === null
              ? null
              : encodePageCursor(DISCOVERY_LIST, [page.next.createdAt, page.next.id]),
        });
      });
    },

    async listPage(req) {
      let after: PageKey | null = null;
      if (req.cursor !== undefined) {
        const parts = decodePageCursor('workflows', 2, req.cursor);
        after = parts === null ? null : deps.pageKey(parts[0] ?? '', parts[1] ?? '');
        if (after === null) return fail('invalid_request', 'cursor is not one this api issued');
      }
      const query = {
        limit: req.limit,
        ...(after === null ? {} : { after }),
        ...(req.projectId === undefined ? {} : { projectId: req.projectId }),
        ...(req.withSubprojects === true ? { withSubprojects: true } : {}),
      };
      return uow.transaction(async (repos) => {
        const page = await repos.workflows.listPage(query);
        return ok({
          workflows: page.workflows,
          nextCursor:
            page.next === null
              ? null
              : encodePageCursor('workflows', [page.next.createdAt, page.next.id]),
        });
      });
    },

    get: (id) =>
      uow.transaction(async (repos) => {
        const wf = await repos.workflows.get(id);
        return wf === null ? notFound(id) : ok(wf);
      }),

    create: (definition, log, source, afterCreate) =>
      uow.transaction(async (repos) => {
        const refused = guardsRefused(definition);
        if (refused !== undefined) return refused;
        const masked = redactionRefused(definition);
        if (masked !== undefined) return masked;
        // A taken id is a 409 whatever the body holds. A server-picked id is new by construction;
        // a taken slug comes back from the insert as a duplicate.
        const slug = deps.newWorkflowId === undefined ? undefined : definition.id;
        if (slug === undefined && (await repos.workflows.get(definition.id)) !== null) {
          return fail('workflow_already_exists', `Workflow ${definition.id} already exists`);
        }
        const restored = restoreRedacted(definition, null);
        if (!restored.ok) return placeholder(restored.path, restored.reason);
        const planned =
          deps.planLimits === true ? await planAdmits(repos, 'workflows', log) : ok(null);
        if (!planned.ok) return planned;
        const named =
          deps.newWorkflowId === undefined
            ? restored.definition
            : { ...restored.definition, id: deps.newWorkflowId() };
        const fresh = deps.defaultRedaction;
        const res = await repos.workflows.create(
          fresh === undefined || named.redaction !== undefined
            ? named
            : { ...named, redaction: { patterns: [...fresh.patterns] } },
          slug,
        );
        if (res.kind === 'duplicate') {
          return fail('workflow_already_exists', `Workflow ${definition.id} already exists`);
        }
        if (afterCreate !== undefined) {
          const after = await afterCreate(repos, res.workflow);
          if (!after.ok) return after;
        }
        await recordAudit(repos.audit, source, {
          ...target(res.workflow),
          action: 'created',
          summary: { after: { name: res.workflow.name, status: res.workflow.status } },
        });
        log.info({ workflow_id: res.workflow.id }, 'workflow created');
        return ok(
          planned.value === null ? res.workflow : { ...res.workflow, planWarning: planned.value },
        );
      }),

    update: async (id, definition, log, source) => {
      const refused = guardsRefused(definition);
      if (refused !== undefined) return refused;
      const masked = redactionRefused(definition);
      if (masked !== undefined) return masked;
      // A pure input check, so it costs no transaction or pool connection.
      if (definition.id !== id) {
        return fail('invalid_request', `Body id ${definition.id} does not match path id ${id}`, [
          { code: 'invalid_request', path: 'body.id', message: 'must equal the path id' },
        ]);
      }
      return uow.transaction((repos) =>
        updateDefinitionIn(repos, id, definition, {
          liveEdit: deps.liveEdit === true,
          log,
          source,
          gitWorkflows: deps.gitWorkflows === true,
        }),
      );
    },

    validate: async (sent) => {
      // Only a definition naming a well-formed hash needs the registry, so only that one reads it.
      const frozen =
        deps.promptRegistry !== true
          ? ok(sent)
          : definitionPromptHashes(sent).length === 0
            ? freezeWith(sent, new Map())
            : await uow.transaction((repos) => freezePrompts(repos, sent));
      // A reference publish would refuse is the answer; checking the rest would only add a type
      // error for the reference itself.
      if (!frozen.ok)
        return {
          errors: (frozen.error.details ?? []).map((d) => ({
            code: 'invalid_prompt_ref' as const,
            path: d.path,
            message: d.message,
          })),
          warnings: [],
          lint: [],
        };
      const definition = frozen.value;
      const checked = validateDefinition(definition, catalog, await optionsFor(definition));
      return {
        errors: checked.ok ? [] : checked.errors.map((e) => ({ ...e })),
        warnings: checked.warnings.map((w) => withWitness(definition, w)),
        lint: [
          ...lintDefinition(definition, {
            catalog,
            extension: deps.extension ?? null,
            httpRequestParams: deps.connections === true,
            ...(deps.outputFields === undefined ? {} : { outputFields: deps.outputFields }),
          }),
          ...unprotectedSends(
            definition,
            // Only a send through a connection needs its declaration, so most validates read nothing.
            deps.declarations !== undefined &&
              definition.nodes.some(
                (n) => isSendNode(n) && connectionsIn(n.params?.['headers']).length > 0,
              )
              ? await deps.declarations()
              : new Map(),
          ),
        ],
      };
    },

    publish: async (id, log, source, actor, clientIp) => {
      const checks = await optionsFor(
        await definitionFor(
          async (repos) => (await repos.workflows.get(id))?.definition ?? null,
          log,
        ),
      );
      const reviewNeeded = deps.requireReview === undefined ? false : await deps.requireReview();
      return uow.transaction((repos) =>
        publishIn(repos, id, log, source, actor, clientIp, checks, reviewNeeded),
      );
    },

    listVersions: (id, page) =>
      uow.transaction(async (repos) => {
        const wf = await repos.workflows.get(id);
        if (wf === null) return notFound(id);
        const list = await repos.workflows.listVersions(id, page);
        const serving =
          wf.publishedVersion === null
            ? null
            : await repos.workflows.getVersion(id, wf.publishedVersion);
        return ok({
          workflow: wf,
          draftChanged:
            serving === null || canonicalJson(serving.definition) !== canonicalJson(wf.definition),
          versions: list.versions,
          nextBefore: list.nextBefore,
        });
      }),

    getVersion: (id, version) =>
      uow.transaction(async (repos) => {
        const wf = await repos.workflows.get(id);
        if (wf === null) return notFound(id);
        const v = await repos.workflows.getVersion(id, version);
        if (v === null) return noVersion(id, version);
        return ok({ version: v, serving: wf.publishedVersion === version });
      }),

    diffPair: (id, from, to) =>
      uow.transaction(async (repos) => {
        const wf = await repos.workflows.get(id);
        if (wf === null) return notFound(id);
        const read = async (ref: VersionRef): Promise<Result<WorkflowDefinition>> => {
          if (ref === 'draft') return ok(wf.definition);
          const v = await repos.workflows.getVersion(id, ref);
          return v === null ? noVersion(id, ref) : ok(v.definition);
        };
        const a = await read(from);
        if (!a.ok) return a;
        const b = await read(to);
        if (!b.ok) return b;
        return ok({ from: a.value, to: b.value });
      }),

    rollback: async (id, version, log, source, actor, clientIp) => {
      const checks = await optionsFor(
        await definitionFor(
          async (repos) => (await repos.workflows.getVersion(id, version))?.definition ?? null,
          log,
        ),
      );
      return uow.transaction(async (repos) => {
        const v = await repos.workflows.getVersion(id, version);
        if (v === null) {
          return (await repos.workflows.get(id)) === null ? notFound(id) : noVersion(id, version);
        }
        // The draft becomes the old definition, then the one publish path checks and freezes it.
        const res = await repos.workflows.update(id, v.definition, { keepPublished: true });
        if (res.kind === 'not_found') return notFound(id);
        log.info({ workflow_id: id, from_version: version }, 'workflow rollback');
        // Rollback isn't gated: an incident fix must not wait for a reviewer.
        return publishIn(repos, id, log, source, actor, clientIp, checks, false, version);
      });
    },

    promote: async (definition, opts) => {
      const refused = guardsRefused(definition);
      if (refused !== undefined) return refused;
      const masked = redactionRefused(definition);
      if (masked !== undefined) return masked;
      const id = definition.id;
      const webhook = definition.trigger.type === 'webhook';
      const checks = await optionsFor(definition);
      // A promotion is never a Git deploy: a Relay-Git-Commit header must not get it past the guard.
      const source: AuditSource = {
        actorType: opts.source.actorType,
        actorId: opts.source.actorId,
        channel: opts.source.channel,
        requestId: opts.source.requestId,
        traceId: opts.source.traceId,
      };
      return uow.transaction(async (repos) => {
        const stored = await repos.workflows.getForUpdate(id);
        const serving = stored === null ? null : stored.publishedVersion;
        if (serving !== opts.expectedVersion)
          return fail(
            'workflow_changed',
            `Workflow ${id} serves ${serving === null ? 'nothing' : `version ${String(serving)}`} now, not what the preview showed; preview it again`,
          );
        if (
          webhook &&
          opts.webhookSecret === null &&
          stored?.definition.trigger.secret === undefined
        )
          return fail(
            'invalid_request',
            `Workflow ${id} has no webhook secret here, so send webhook_secret`,
            [
              {
                code: 'invalid_request',
                path: 'body.webhook_secret',
                message: 'required for a new webhook workflow',
              },
            ],
          );
        const trigger = !webhook
          ? definition.trigger
          : // REDACTED keeps the stored secret, as an edit read back from a GET does.
            { ...definition.trigger, secret: opts.webhookSecret ?? REDACTED };
        const next = { ...definition, trigger };
        // Multi mode never lets a promoted bundle pick an install-wide id (REQ-705, REQ-706): a new
        // workflow gets a server id and keeps the bundle's id as its slug in this workspace.
        const slug = stored === null && deps.newWorkflowId !== undefined ? id : undefined;
        const promotedId =
          slug === undefined || deps.newWorkflowId === undefined ? id : deps.newWorkflowId();
        if (stored === null) {
          if (deps.planLimits === true) {
            const planned = await planAdmits(repos, 'workflows', opts.log);
            if (!planned.ok) return planned;
          }
          const fresh = deps.defaultRedaction;
          const named = { ...next, id: promotedId };
          const res = await repos.workflows.create(
            fresh === undefined || named.redaction !== undefined
              ? named
              : { ...named, redaction: { patterns: [...fresh.patterns] } },
            slug,
          );
          if (res.kind === 'duplicate')
            // No row by that id means another workflow here holds it as a slug (multi mode).
            return (await repos.workflows.get(id)) === null
              ? fail('workflow_already_exists', `Workflow ${id} already exists in this workspace`)
              : fail('workflow_changed', `Workflow ${id} was created meanwhile; preview it again`);
          await recordAudit(repos.audit, source, {
            ...target(res.workflow),
            action: 'created',
            summary: { after: { name: res.workflow.name, status: res.workflow.status } },
          });
        } else {
          // Kept serving until publish below freezes the new version in this same transaction.
          const updated = await updateDefinitionIn(repos, id, next, {
            liveEdit: true,
            log: opts.log,
            source,
            gitWorkflows: deps.gitWorkflows === true,
          });
          if (!updated.ok) return updated;
        }
        const published = await publishIn(
          repos,
          promotedId,
          opts.log,
          source,
          opts.actor,
          opts.clientIp,
          checks,
          // A promotion is the approver's decision; it doesn't wait for a draft review (D-1701).
          false,
        );
        if (!published.ok) return published;
        await recordAudit(repos.audit, source, {
          ...target(published.value.workflow),
          action: 'promotion_published',
          summary: { ...opts.audit, new_version: published.value.workflow.publishedVersion },
        });
        return published;
      });
    },
  };
}
