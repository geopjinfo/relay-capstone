import { sql, type ExpressionBuilder, type Kysely, type Selectable } from 'kysely';
import { DomainError, parseDefinition, type WorkflowDefinition } from '@relay/engine';
import { RepositoryError } from '../errors.js';
import type { Database, WorkflowsTable } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';
import { createdKey, emitKey, toPageKey, type PageKey } from './page-key.js';

export type WorkflowStatus = 'draft' | 'published';

export interface WorkflowRecord {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly status: WorkflowStatus;
  /** Verbatim, `trigger.secret` included; api response mappers redact it. */
  readonly definition: WorkflowDefinition;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly publishedAt: Date | null;
  /**
   * The version that serves triggers (REQ-220); null exactly when `status` is draft. Under
   * RELAY_LIVE_EDIT `definition` can be a newer draft than this version.
   */
  readonly publishedVersion: number | null;
}

/** What a trigger runs: the serving version, or the draft when nothing serves (REQ-220). */
export interface TriggerTarget {
  readonly id: string;
  readonly status: WorkflowStatus;
  /** Null when no version serves; `definition` is then the draft, for the webhook check only. */
  readonly version: number | null;
  readonly definition: WorkflowDefinition;
}

/** The Git deploy that published a version (REQ-506). */
export interface WorkflowVersionGit {
  readonly commit: string;
  /** The pull request that merged the commit, when the deploy named one. */
  readonly pullRequest: string | null;
}

/** One frozen version (REQ-220). */
export interface WorkflowVersionRecord {
  readonly workflowId: string;
  readonly version: number;
  readonly definition: WorkflowDefinition;
  readonly createdAt: Date;
  /** Null for a version not published by a Git deploy. */
  readonly git: WorkflowVersionGit | null;
}

/** A published workflow as callers see it: its serving version, never a live-edit draft (REQ-621). */
export interface ServingWorkflow {
  readonly id: string;
  readonly version: number;
  readonly definition: WorkflowDefinition;
}

export interface ServingPage {
  readonly workflows: readonly ServingWorkflow[];
  /** Null on the last page. */
  readonly next: PageKey | null;
}

/** A version without its definition, for the history list (REQ-221). */
export interface WorkflowVersionSummary {
  readonly version: number;
  readonly createdAt: Date;
  readonly git: WorkflowVersionGit | null;
}

export interface VersionPageQuery {
  /** 1 to WORKFLOW_PAGE_MAX. */
  readonly limit: number;
  /** Only versions below this number. */
  readonly before?: number;
}

export interface VersionPage {
  readonly versions: readonly WorkflowVersionSummary[];
  /** Pass back as `before`; null on the last page. */
  readonly nextBefore: number | null;
}

export interface UpdateOptions {
  /**
   * RELAY_LIVE_EDIT (REQ-220): change only the draft; a published workflow stays published and
   * its version keeps serving. Off, the edit takes it back to draft (D-024).
   */
  readonly keepPublished: boolean;
}

export type CreateOutcome =
  { readonly kind: 'created'; readonly workflow: WorkflowRecord } | { readonly kind: 'duplicate' };
export type UpdateOutcome =
  { readonly kind: 'updated'; readonly workflow: WorkflowRecord } | { readonly kind: 'not_found' };
export type PublishOutcome =
  | {
      readonly kind: 'published';
      readonly workflow: WorkflowRecord;
      /** False when the definition equals the latest version, which serves again unchanged. */
      readonly newVersion: boolean;
    }
  | { readonly kind: 'not_found' }
  /** The definition changed after the caller validated it. */
  | { readonly kind: 'changed' };

export interface WorkflowRepository {
  /**
   * A new draft; its id is the definition's id. `slug` is the name the client chose when the
   * server picked the id (multi mode, REQ-705); a slug taken in the workspace is a duplicate.
   */
  create(definition: WorkflowDefinition, slug?: string): Promise<CreateOutcome>;
  /**
   * Seeds only: inserts as published, with the definition as version 1, unless the id exists, so
   * an API edit survives (D-026). With `slug`, the id is server-picked and a slug taken in the
   * workspace counts as present (REQ-719).
   */
  insertPublishedIfAbsent(definition: WorkflowDefinition, slug?: string): Promise<boolean>;
  get(id: string): Promise<WorkflowRecord | null>;
  /** `get` with the row locked FOR UPDATE: an api edit that reads stored values before it writes. */
  getForUpdate(id: string): Promise<WorkflowRecord | null>;
  /**
   * The definition a trigger would run, read with the workflow (REQ-220). `slug` finds it by its
   * slug in the workspace, as a definition names another workflow (REQ-705), or by its id when no
   * slug matches; in single mode a workflow's slug is its id, so both find the same row.
   */
  getTriggerTarget(id: string, by?: 'id' | 'slug'): Promise<TriggerTarget | null>;
  /** A workflow's versions, newest first, keyset on the number (REQ-221). */
  listVersions(workflowId: string, query: VersionPageQuery): Promise<VersionPage>;
  /** One version, or null when the workflow has no such version (REQ-221). */
  getVersion(workflowId: string, version: number): Promise<WorkflowVersionRecord | null>;
  /** Every workflow, newest first; with `withSubprojects`, the project's whole subtree too. */
  list(projectId?: string, withSubprojects?: boolean): Promise<readonly WorkflowRecord[]>;
  /** `list` keyset paged on (created_at desc, id asc), the same order. */
  listPage(query: WorkflowPageQuery): Promise<WorkflowPage>;
  /**
   * Published workflows with their serving version's definition, in `listPage`'s order and keyset
   * (REQ-621). Drafts are left out; under live edit the draft never shows.
   */
  listServingPage(query: WorkflowPageQuery): Promise<ServingPage>;
  /** Replaces the definition; a published workflow moves back to draft (D-024) unless kept. */
  update(id: string, definition: WorkflowDefinition, opts?: UpdateOptions): Promise<UpdateOutcome>;
  /**
   * Publishes `id` only if its stored definition still equals `validated`, the one the caller
   * just validated, so a concurrent edit can't publish unchecked. Freezes it as the next version,
   * or serves the latest version again when the definition equals it, so publishing twice makes
   * one version (REQ-220). Locks the workflow row first (FOR NO KEY UPDATE), so concurrent
   * publishes number in turn while triggers keep inserting runs. `frozen` is what the version
   * holds when it differs from the draft: the draft with its prompt references resolved (REQ-282). A new version also records `git`, the
   * deploy that published it (REQ-506); a version served again keeps what it recorded first.
   */
  publish(
    id: string,
    validated: WorkflowDefinition,
    frozen?: WorkflowDefinition,
    git?: WorkflowVersionGit,
  ): Promise<PublishOutcome>;
}

const gitOf = (row: {
  readonly git_commit: string | null;
  readonly git_pull_request: string | null;
}): WorkflowVersionGit | null =>
  row.git_commit === null ? null : { commit: row.git_commit, pullRequest: row.git_pull_request };

/** The most rows one workflows page holds (REQ-225). */
export const WORKFLOW_PAGE_MAX = 200;

// Definitions don't bound the id; past this a cursor would outgrow a query string.
const WORKFLOW_KEY_ID = /^[\s\S]{1,512}$/;

/** A decoded workflows cursor's parts, or null when they aren't a key this list emits. */
export const toWorkflowPageKey = (createdAt: string, id: string): PageKey | null =>
  toPageKey(createdAt, id, WORKFLOW_KEY_ID);

export interface WorkflowPageQuery {
  /** 1 to WORKFLOW_PAGE_MAX. */
  readonly limit: number;
  readonly after?: PageKey;
  readonly projectId?: string;
  /** With `projectId`: also the workflows in its nested projects (REQ-451). */
  readonly withSubprojects?: boolean;
}

export interface WorkflowPage {
  readonly workflows: readonly WorkflowRecord[];
  /** Null on the last page. */
  readonly next: PageKey | null;
}

const COLUMNS = [
  'id',
  'name',
  'description',
  'status',
  'definition',
  'created_at',
  'updated_at',
  'published_at',
  'published_version',
] as const;

function toWorkflow(
  row: Pick<Selectable<WorkflowsTable>, (typeof COLUMNS)[number]>,
): WorkflowRecord {
  const parsed = parseDefinition(row.definition);
  if (!parsed.ok) {
    throw new RepositoryError('unexpected_row', `workflows.definition of ${row.id} does not parse`);
  }
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    status: row.status,
    definition: parsed.definition,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    publishedAt: row.published_at,
    publishedVersion: row.published_version,
  };
}

function parsed(id: string, column: string, raw: unknown): WorkflowDefinition {
  const res = parseDefinition(raw);
  if (!res.ok) throw new RepositoryError('unexpected_row', `${column} of ${id} does not parse`);
  return res.definition;
}

const json = (definition: WorkflowDefinition): string => JSON.stringify(definition);

/** With a scope, every read and write sees only that workspace's workflows (REQ-210). */
export function createWorkflowRepository(
  db: Kysely<Database>,
  scope?: WorkspaceScope,
): WorkflowRepository {
  const ws = scope?.workspaceId;
  const inWorkspace = (eb: ExpressionBuilder<Database, 'workflows'>) =>
    ws === undefined ? eb.lit(true) : eb('workspace_id', '=', ws);
  // The project and, when asked, every project under it. The parent key keeps descendants in the
  // start project's workspace, and the outer workspace filter holds the workflows to it too.
  const inProject = (projectId: string, withSubprojects: boolean | undefined) =>
    withSubprojects === true
      ? (eb: ExpressionBuilder<Database, 'workflows'>) =>
          eb(
            'project_id',
            'in',
            sql<string>`(WITH RECURSIVE tree (id) AS (
              SELECT id FROM projects WHERE id = ${projectId}
              UNION
              SELECT p.id FROM projects p JOIN tree ON p.parent_id = tree.id
            ) SELECT id FROM tree)`,
          )
      : (eb: ExpressionBuilder<Database, 'workflows'>) => eb('project_id', '=', projectId);
  return {
    async create(definition, slug) {
      // ON CONFLICT instead of catching 23505: a unique violation would abort the caller's
      // whole transaction. No target, so a taken id and a taken slug both come back empty.
      const row = await db
        .insertInto('workflows')
        .values({
          id: definition.id,
          name: definition.name,
          description: definition.description ?? null,
          status: 'draft',
          definition: json(definition),
          workspace_id: ws,
          ...(slug === undefined ? {} : { slug }),
        })
        .onConflict((oc) => oc.doNothing())
        .returning(COLUMNS)
        .executeTakeFirst();
      return row === undefined
        ? { kind: 'duplicate' }
        : { kind: 'created', workflow: toWorkflow(row) };
    },

    async insertPublishedIfAbsent(definition, slug) {
      const row = await db
        .insertInto('workflows')
        .values({
          id: definition.id,
          name: definition.name,
          description: definition.description ?? null,
          status: 'published',
          definition: json(definition),
          published_at: sql<Date>`now()`,
          published_version: 1,
          workspace_id: ws,
          ...(slug === undefined ? {} : { slug }),
        })
        // No target: a seed id that a multi-mode workflow already holds as its slug is skipped too.
        .onConflict((oc) => oc.doNothing())
        .returning('workspace_id')
        .executeTakeFirst();
      if (row === undefined) return false;
      // The version reference is deferred, so this row lands before commit checks it.
      await db
        .insertInto('workflow_versions')
        .values({
          workspace_id: row.workspace_id,
          workflow_id: definition.id,
          version: 1,
          definition: json(definition),
        })
        .execute();
      return true;
    },

    async get(id) {
      const row = await db
        .selectFrom('workflows')
        .select(COLUMNS)
        .where('id', '=', id)
        .where(inWorkspace)
        .executeTakeFirst();
      return row === undefined ? null : toWorkflow(row);
    },

    async getForUpdate(id) {
      const row = await db
        .selectFrom('workflows')
        .select(COLUMNS)
        .where('id', '=', id)
        .where(inWorkspace)
        .forUpdate()
        .executeTakeFirst();
      return row === undefined ? null : toWorkflow(row);
    },

    async getTriggerTarget(id, by = 'id') {
      const row = await db
        .selectFrom('workflows as w')
        .leftJoin('workflow_versions as v', (join) =>
          join
            .onRef('v.workspace_id', '=', 'w.workspace_id')
            .onRef('v.workflow_id', '=', 'w.id')
            .onRef('v.version', '=', 'w.published_version'),
        )
        .select([
          'w.id',
          'w.status',
          'w.definition',
          'w.published_version',
          'v.definition as version_definition',
        ])
        // By slug, an id still finds its workflow, so a multi-mode definition that copied an id
        // from a response keeps working; a slug match wins over an id match.
        .where((eb) =>
          by === 'slug' ? eb.or([eb('w.slug', '=', id), eb('w.id', '=', id)]) : eb('w.id', '=', id),
        )
        .orderBy(sql`w.slug = ${id}`, 'desc')
        .limit(1)
        .where((eb) => (ws === undefined ? eb.lit(true) : eb('w.workspace_id', '=', ws)))
        .executeTakeFirst();
      if (row === undefined) return null;
      if (row.published_version === null) {
        return {
          id: row.id,
          status: row.status,
          version: null,
          definition: parsed(row.id, 'workflows.definition', row.definition),
        };
      }
      return {
        id: row.id,
        status: row.status,
        version: row.published_version,
        definition: parsed(row.id, 'workflow_versions.definition', row.version_definition),
      };
    },

    async listVersions(workflowId, query) {
      const { limit, before } = query;
      if (!Number.isInteger(limit) || limit < 1 || limit > WORKFLOW_PAGE_MAX)
        throw new DomainError(
          'invalid_argument',
          `limit must be 1 to ${String(WORKFLOW_PAGE_MAX)}`,
        );
      let q = db
        .selectFrom('workflow_versions')
        .select(['version', 'created_at', 'git_commit', 'git_pull_request'])
        .where('workflow_id', '=', workflowId)
        .where((eb) => (ws === undefined ? eb.lit(true) : eb('workspace_id', '=', ws)))
        .orderBy('version', 'desc')
        .limit(limit + 1);
      if (before !== undefined) q = q.where('version', '<', before);
      const rows = await q.execute();
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        versions: page.map((r) => ({
          version: r.version,
          createdAt: r.created_at,
          git: gitOf(r),
        })),
        nextBefore: rows.length > limit && last !== undefined ? last.version : null,
      };
    },

    async getVersion(workflowId, version) {
      const row = await db
        .selectFrom('workflow_versions')
        .select([
          'workflow_id',
          'version',
          'definition',
          'created_at',
          'git_commit',
          'git_pull_request',
        ])
        .where('workflow_id', '=', workflowId)
        .where('version', '=', version)
        .where((eb) => (ws === undefined ? eb.lit(true) : eb('workspace_id', '=', ws)))
        .executeTakeFirst();
      if (row === undefined) return null;
      return {
        workflowId: row.workflow_id,
        version: row.version,
        definition: parsed(workflowId, 'workflow_versions.definition', row.definition),
        createdAt: row.created_at,
        git: gitOf(row),
      };
    },

    async list(projectId, withSubprojects) {
      let q = db
        .selectFrom('workflows')
        .select(COLUMNS)
        .where(inWorkspace)
        .orderBy('created_at', 'desc')
        .orderBy('id');
      if (projectId !== undefined) q = q.where(inProject(projectId, withSubprojects));
      return (await q.execute()).map(toWorkflow);
    },

    async listServingPage(query) {
      const { limit, after } = query;
      if (!Number.isInteger(limit) || limit < 1 || limit > WORKFLOW_PAGE_MAX)
        throw new DomainError(
          'invalid_argument',
          `limit must be 1 to ${String(WORKFLOW_PAGE_MAX)}`,
        );
      if (after !== undefined && toWorkflowPageKey(after.createdAt, after.id) === null)
        throw new DomainError('invalid_argument', 'malformed workflow page key');
      let q = db
        .selectFrom('workflows as w')
        .innerJoin('workflow_versions as v', (join) =>
          join
            .onRef('v.workspace_id', '=', 'w.workspace_id')
            .onRef('v.workflow_id', '=', 'w.id')
            .onRef('v.version', '=', 'w.published_version'),
        )
        .select(['w.id', 'v.version', 'v.definition', createdKey('w.created_at').as('created_key')])
        .where((eb) => (ws === undefined ? eb.lit(true) : eb('w.workspace_id', '=', ws)))
        .where('w.status', '=', 'published')
        .orderBy('w.created_at', 'desc')
        .orderBy('w.id')
        .limit(limit + 1);
      if (after !== undefined) {
        const at = sql<Date>`${after.createdAt}::timestamptz`;
        // Same keyset as listPage: older, or the same instant and a later id.
        q = q
          .where('w.created_at', '<=', at)
          .where((eb) =>
            eb.or([
              eb('w.created_at', '<', at),
              eb.and([eb('w.created_at', '=', at), eb('w.id', '>', after.id)]),
            ]),
          );
      }
      const rows = await q.execute();
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        workflows: page.map((row) => ({
          id: row.id,
          version: row.version,
          definition: parsed(row.id, 'workflow_versions.definition', row.definition),
        })),
        next:
          rows.length > limit && last !== undefined
            ? emitKey(last.created_key, last.id, WORKFLOW_KEY_ID, 'workflows')
            : null,
      };
    },

    async listPage(query) {
      const { limit, after } = query;
      if (!Number.isInteger(limit) || limit < 1 || limit > WORKFLOW_PAGE_MAX)
        throw new DomainError(
          'invalid_argument',
          `limit must be 1 to ${String(WORKFLOW_PAGE_MAX)}`,
        );
      if (after !== undefined && toWorkflowPageKey(after.createdAt, after.id) === null)
        throw new DomainError('invalid_argument', 'malformed workflow page key');
      let q = db
        .selectFrom('workflows')
        .select([...COLUMNS, createdKey('created_at').as('created_key')])
        .where(inWorkspace)
        .orderBy('created_at', 'desc')
        .orderBy('id')
        .limit(limit + 1);
      if (query.projectId !== undefined) {
        q = q.where(inProject(query.projectId, query.withSubprojects));
      }
      if (after !== undefined) {
        const at = sql<Date>`${after.createdAt}::timestamptz`;
        // Mixed directions, so no row comparison: older, or the same instant and a later id.
        // The redundant `<=` gives the index scan a range bound instead of a filter.
        q = q
          .where('created_at', '<=', at)
          .where((eb) =>
            eb.or([
              eb('created_at', '<', at),
              eb.and([eb('created_at', '=', at), eb('id', '>', after.id)]),
            ]),
          );
      }
      const rows = await q.execute();
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        workflows: page.map(toWorkflow),
        next:
          rows.length > limit && last !== undefined
            ? emitKey(last.created_key, last.id, WORKFLOW_KEY_ID, 'workflows')
            : null,
      };
    },

    async update(id, definition, opts = { keepPublished: false }) {
      // Same invariant as create: a row stores only the definition with its own id.
      if (definition.id !== id) {
        throw new RepositoryError('unexpected_row', `definition ${definition.id} given for ${id}`);
      }
      const draft = {
        name: definition.name,
        description: definition.description ?? null,
        definition: json(definition),
        updated_at: sql<Date>`now()`,
      };
      const row = await db
        .updateTable('workflows')
        .set(
          opts.keepPublished
            ? draft
            : { ...draft, status: 'draft', published_at: null, published_version: null },
        )
        .where('id', '=', id)
        .where(inWorkspace)
        .returning(COLUMNS)
        .executeTakeFirst();
      return row === undefined
        ? { kind: 'not_found' }
        : { kind: 'updated', workflow: toWorkflow(row) };
    },

    async publish(id, validated, frozen = validated, git) {
      const body = json(validated);
      const versionBody = json(frozen);
      const locked = await db
        .selectFrom('workflows')
        .select(['workspace_id', sql<boolean>`definition = ${body}::jsonb`.as('same')])
        .where('id', '=', id)
        .where(inWorkspace)
        // Serializes publishes without blocking the key-share locks that run inserts take.
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (locked === undefined) return { kind: 'not_found' };
      if (!locked.same) return { kind: 'changed' };
      const latest = await db
        .selectFrom('workflow_versions')
        .select(['version', sql<boolean>`definition = ${versionBody}::jsonb`.as('same')])
        .where('workspace_id', '=', locked.workspace_id)
        .where('workflow_id', '=', id)
        .orderBy('version', 'desc')
        .limit(1)
        .executeTakeFirst();
      const reuse = latest?.same === true ? latest.version : null;
      const newVersion = reuse === null;
      const version = reuse ?? (latest?.version ?? 0) + 1;
      if (newVersion) {
        await db
          .insertInto('workflow_versions')
          .values({
            workspace_id: locked.workspace_id,
            workflow_id: id,
            version,
            definition: versionBody,
            git_commit: git?.commit ?? null,
            git_pull_request: git?.pullRequest ?? null,
          })
          .execute();
      }
      const row = await db
        .updateTable('workflows')
        .set({
          status: 'published',
          published_version: version,
          // Publishing an already published workflow keeps the time it first froze.
          published_at: sql<Date>`coalesce(published_at, now())`,
          updated_at: sql<Date>`now()`,
        })
        .where('id', '=', id)
        .where(inWorkspace)
        .returning(COLUMNS)
        .executeTakeFirstOrThrow();
      return { kind: 'published', workflow: toWorkflow(row), newVersion };
    },
  };
}
