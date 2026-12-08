import { WorkflowDefinition, WorkflowUi, type ErrorDetail } from '@relay/contract';
import type { BuilderDraftRow, Repositories, UnitOfWork, WorkflowRecord } from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import { fail, ok, type Result } from './result.js';
import { updateDefinitionIn } from './workflow-service.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson } from '../lib/canonical-json.js';
import { keepDraftSecrets, redactDraftDefinition } from '../lib/redact.js';

export interface BuilderUiView {
  readonly ui: WorkflowUi;
  readonly revision: number;
  readonly updatedAt: Date | null;
}

export interface BuilderView extends BuilderUiView {
  readonly workflow: WorkflowRecord;
}

export interface BuilderDraftView {
  readonly draft: {
    readonly definition: Record<string, unknown>;
    readonly ui: WorkflowUi;
    readonly revision: number;
    readonly stale: boolean;
    readonly updatedAt: Date;
  } | null;
  readonly commitUnpublishes: boolean;
}

/** The editor's side of a workflow (REQ-313, ADR-0004): its sidecar next to the definition. */
export interface BuilderService {
  get(workflowId: string): Promise<Result<BuilderView>>;
  /** Replaces the sidecar when `expected` is still its revision; 409 `revision_conflict` if not. */
  saveUi(
    workflowId: string,
    ui: WorkflowUi,
    expected: number,
    source: AuditSource,
  ): Promise<Result<BuilderUiView>>;
  /** The autosave copy (REQ-314), or null; reading it never touches the workflow. */
  getDraft(workflowId: string): Promise<Result<BuilderDraftView>>;
  /**
   * Replaces the autosave copy at revision `expected` (0 starts one). Never writes the workflow.
   * With `basedOn`, a workflow whose definition no longer equals it is 409 `workflow_changed`.
   */
  saveDraft(
    workflowId: string,
    draft: { readonly definition: Record<string, unknown>; readonly ui: WorkflowUi },
    expected: number,
    source: AuditSource,
    basedOn?: unknown,
  ): Promise<Result<BuilderDraftView>>;
  /**
   * Makes the draft the workflow's definition and layout in one transaction, through PUT
   * /workflows/{id}'s path (D-024, secret restore, audit), then deletes it.
   */
  commitDraft(
    workflowId: string,
    expected: number,
    log: Logger,
    source: AuditSource,
  ): Promise<Result<BuilderView>>;
  /** Deletes the draft at revision `expected`. */
  discardDraft(workflowId: string, expected: number): Promise<Result<null>>;
}

const EMPTY_UI: WorkflowUi = { schema: 1, nodes: {}, notes: [], groups: [] };

const notFound = <T>(id: string) => fail<T>('not_found', `Workflow ${id} not found`);

/**
 * What the canvas may show for this definition: entries for node ids it no longer has are left
 * out, and a note pinned to one becomes a free note. The stored copy keeps them, so undoing a
 * delete in the JSON view brings the layout back.
 */
export function uiForDefinition(ui: WorkflowUi, nodeIds: ReadonlySet<string>): WorkflowUi {
  return {
    ...ui,
    nodes: Object.fromEntries(Object.entries(ui.nodes).filter(([id]) => nodeIds.has(id))),
    notes: ui.notes.map((n) => {
      if (n.attached_to === undefined || nodeIds.has(n.attached_to)) return n;
      return { id: n.id, x: n.x, y: n.y, w: n.w, h: n.h, text: n.text };
    }),
  };
}

/** A stored sidecar that no longer parses (a later schema, a hand edit) opens as empty. */
function parseStored(raw: unknown): WorkflowUi {
  const parsed = WorkflowUi.safeParse(raw);
  return parsed.success ? parsed.data : EMPTY_UI;
}

const writer = (s: AuditSource): string | null =>
  s.actorId === null ? s.actorType : `${s.actorType}:${s.actorId}`;

const DraftDefinition = z.record(z.string(), z.unknown());
/**
 * PUT /workflows/{id}'s body limit (BODY_LIMIT_BYTES in app.ts): a draft must commit into a
 * workflow that a GET followed by a PUT can still round-trip.
 */
export const DRAFT_DEFINITION_MAX_BYTES = 1_048_576;
const utf8 = new TextEncoder();
const DraftNodes = z.object({ nodes: z.array(z.object({ id: z.string() })) });

/** Node ids a half-built draft already names; its layout is filtered to them. */
function draftNodeIds(definition: unknown): ReadonlySet<string> {
  const parsed = DraftNodes.safeParse(definition);
  return new Set(parsed.success ? parsed.data.nodes.map((n) => n.id) : []);
}

const definitionSha = (definition: unknown): string =>
  createHash('sha256').update(canonicalJson(definition)).digest('hex');

const draftConflict = <T>(id: string, expected: number, row: BuilderDraftRow | null) =>
  fail<T>(
    'revision_conflict',
    row === null
      ? `Workflow ${id} has no builder draft; save one with If-Match 0`
      : `The builder draft of ${id} is at revision ${String(row.revision)}, not ${String(expected)}`,
  );

/** The draft's definition with the checks PUT /workflows/{id} runs on its body. */
function parseDraftDefinition(id: string, raw: unknown): Result<WorkflowDefinition> {
  const parsed = WorkflowDefinition.safeParse(raw);
  if (!parsed.success) {
    const details: ErrorDetail[] = parsed.error.issues.map((i) => ({
      code: 'invalid_request',
      path: ['definition', ...i.path.map(String)].join('.'),
      message: i.message,
    }));
    return fail('invalid_request', `The builder draft of ${id} is not a definition yet`, details);
  }
  if (parsed.data.id !== id) {
    return fail('invalid_request', `Draft id ${parsed.data.id} does not match path id ${id}`, [
      { code: 'invalid_request', path: 'definition.id', message: 'must equal the path id' },
    ]);
  }
  return ok(parsed.data);
}

export function createBuilderService(deps: {
  readonly uow: UnitOfWork<
    Pick<
      Repositories,
      'workflows' | 'workflowUi' | 'builderDrafts' | 'audit' | 'workflowGitSources'
    >
  >;
  /** RELAY_LIVE_EDIT (REQ-220): a commit keeps a published workflow serving. */
  readonly liveEdit: boolean;
  /** RELAY_GIT_WORKFLOWS (REQ-504): a commit refuses a workflow managed in Git. */
  readonly gitWorkflows?: boolean;
}): BuilderService {
  const { uow } = deps;
  const draftView = (row: BuilderDraftRow | null, wf: WorkflowRecord): BuilderDraftView => ({
    draft:
      row === null
        ? null
        : {
            definition: redactDraftDefinition(DraftDefinition.catch({}).parse(row.definition)),
            ui: uiForDefinition(parseStored(row.ui), draftNodeIds(row.definition)),
            revision: row.revision,
            stale: row.baseSha256 !== definitionSha(wf.definition),
            updatedAt: row.updatedAt,
          },
    commitUnpublishes: wf.status === 'published' && !deps.liveEdit,
  });
  return {
    get: (id) =>
      uow.transaction(async (repos) => {
        const workflow = await repos.workflows.get(id);
        if (workflow === null) return notFound<BuilderView>(id);
        const row = await repos.workflowUi.get(id);
        const ids = new Set(workflow.definition.nodes.map((n) => n.id));
        return ok({
          workflow,
          ui: uiForDefinition(parseStored(row.ui), ids),
          revision: row.revision,
          updatedAt: row.updatedAt,
        });
      }),
    saveUi: (id, ui, expected, source) =>
      uow.transaction(async (repos) => {
        // The workflow first, so a save for a missing one is a 404, not a foreign key error.
        const workflow = await repos.workflows.get(id);
        if (workflow === null) return notFound<BuilderUiView>(id);
        const res = await repos.workflowUi.save(id, ui, expected, writer(source));
        if (res.kind === 'conflict') {
          return fail<BuilderUiView>(
            'revision_conflict',
            `The builder copy of ${id} is at revision ${String(res.row.revision)}, not ${String(expected)}`,
          );
        }
        // Filtered as a read is, so a client can use the answer as its view.
        const ids = new Set(workflow.definition.nodes.map((n) => n.id));
        return ok({
          ui: uiForDefinition(parseStored(res.row.ui), ids),
          revision: res.row.revision,
          updatedAt: res.row.updatedAt,
        });
      }),
    getDraft: (id) =>
      uow.transaction(async (repos) => {
        const wf = await repos.workflows.get(id);
        if (wf === null) return notFound<BuilderDraftView>(id);
        return ok(draftView(await repos.builderDrafts.get(id), wf));
      }),
    saveDraft: (id, draft, expected, source, basedOn) =>
      uow.transaction(async (repos) => {
        const wf = await repos.workflows.get(id);
        if (wf === null) return notFound<BuilderDraftView>(id);
        if (basedOn !== undefined && definitionSha(basedOn) !== definitionSha(wf.definition)) {
          return fail<BuilderDraftView>(
            'workflow_changed',
            `Workflow ${id} changed while this draft was being made; make it again`,
          );
        }
        if (utf8.encode(JSON.stringify(draft.definition)).length > DRAFT_DEFINITION_MAX_BYTES) {
          return fail<BuilderDraftView>(
            'payload_too_large',
            'The draft definition is over 1 MiB as JSON, the most PUT /workflows/{id} takes',
          );
        }
        const prev = expected === 0 ? null : await repos.builderDrafts.get(id);
        const res = await repos.builderDrafts.save(
          id,
          { definition: keepDraftSecrets(draft.definition, prev?.definition), ui: draft.ui },
          expected,
          writer(source),
          definitionSha(wf.definition),
        );
        if (res.kind === 'conflict') return draftConflict<BuilderDraftView>(id, expected, res.row);
        return ok(draftView(res.row, wf));
      }),
    commitDraft: (id, expected, log, source) =>
      uow.transaction(async (repos) => {
        // Workflow row first, then the draft: the same order as a cascade from the workflow.
        const wf = await repos.workflows.getForUpdate(id);
        if (wf === null) return notFound<BuilderView>(id);
        const row = await repos.builderDrafts.getForUpdate(id);
        if (row === null || row.revision !== expected) {
          return draftConflict<BuilderView>(id, expected, row);
        }
        if (row.baseSha256 !== definitionSha(wf.definition)) {
          return fail<BuilderView>(
            'workflow_changed',
            `Workflow ${id} changed after this draft started; review the draft against it first`,
          );
        }
        const definition = parseDraftDefinition(id, row.definition);
        if (!definition.ok) return definition;
        const updated = await updateDefinitionIn(repos, id, definition.value, {
          liveEdit: deps.liveEdit,
          log,
          source,
          gitWorkflows: deps.gitWorkflows === true,
          draftBy: row.updatedBy,
        });
        if (!updated.ok) return updated;
        const ids = new Set(updated.value.definition.nodes.map((n) => n.id));
        const ui = await repos.workflowUi.replace(id, parseStored(row.ui), writer(source));
        await repos.builderDrafts.remove(id, expected);
        return ok({
          workflow: updated.value,
          ui: uiForDefinition(parseStored(ui.ui), ids),
          revision: ui.revision,
          updatedAt: ui.updatedAt,
        });
      }),
    discardDraft: (id, expected) =>
      uow.transaction(async (repos) => {
        if ((await repos.workflows.get(id)) === null) return notFound<null>(id);
        if (await repos.builderDrafts.remove(id, expected)) return ok(null);
        return draftConflict<null>(id, expected, await repos.builderDrafts.get(id));
      }),
  };
}
