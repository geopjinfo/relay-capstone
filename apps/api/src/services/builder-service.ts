import { WorkflowUi } from '@relay/contract';
import type { Repositories, UnitOfWork, WorkflowRecord } from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import { fail, ok, type Result } from './result.js';

export interface BuilderUiView {
  readonly ui: WorkflowUi;
  readonly revision: number;
  readonly updatedAt: Date | null;
}

export interface BuilderView extends BuilderUiView {
  readonly workflow: WorkflowRecord;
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

export function createBuilderService(deps: {
  readonly uow: UnitOfWork<Pick<Repositories, 'workflows' | 'workflowUi'>>;
}): BuilderService {
  const { uow } = deps;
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
  };
}
