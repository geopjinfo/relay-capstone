import { z } from 'zod';
import { Workflow } from './workflows.js';
import { CompileQuestions } from './compile.js';

// Per-field bounds stop a client storing a novel; the total cap below keeps every layout the
// schema accepts inside the save route's 512 KiB body limit, so a valid layout always saves.
/** UTF-8 bytes of one layout as compact JSON, leaving room for `{"ui": ...}` in the body. */
export const WORKFLOW_UI_MAX_BYTES = 448 * 1_024;
const utf8 = new TextEncoder();
const NodeId = z.string().min(1).max(200);
const Coord = z.number().min(-1_000_000).max(1_000_000);
const Size = z.number().min(0).max(10_000);
const Short = z.string().max(120);
const ItemId = z.string().min(1).max(64);

export const WorkflowUiNode = z.strictObject({
  x: Coord,
  y: Coord,
  /** The plain step name shown on the card; the node id stays what templates use. */
  label: Short.optional(),
  description: z.string().max(2000).optional(),
  /** Words for a condition's two ways out ("Refund" and "Not a refund"). */
  branch_labels: z
    .strictObject({
      on_true: z.string().max(60).optional(),
      on_false: z.string().max(60).optional(),
    })
    .optional(),
  collapsed: z.boolean().optional(),
  group_id: ItemId.optional(),
  /**
   * The fingerprint of the step as the NL compiler wrote it (REQ-328 part three); the card is
   * marked "AI drafted" while the step still has this fingerprint.
   */
  drafted: z
    .string()
    .regex(/^[0-9a-f]{16}$/)
    .optional(),
  /** The "Ask AI" composer's parts (REQ-321); the definition holds only the prompt and schema. */
  composer: z
    .strictObject({
      instructions: z.string().max(8000).optional(),
      inputs: z.array(z.string().max(300)).max(50).optional(),
      option_descriptions: z
        .record(z.string().max(200), z.string().max(500))
        .refine((o) => Object.keys(o).length <= 100, { error: 'at most 100 options' })
        .optional(),
    })
    .optional(),
});
export type WorkflowUiNode = z.infer<typeof WorkflowUiNode>;

/** A plain-text note on the canvas (no markup, D-533), optionally pinned to a step. */
export const WorkflowUiNote = z.strictObject({
  id: ItemId,
  x: Coord,
  y: Coord,
  w: Size,
  h: Size,
  text: z.string().max(4000),
  attached_to: NodeId.optional(),
});

export const WorkflowUiGroup = z.strictObject({
  id: ItemId,
  label: Short,
  collapsed: z.boolean().optional(),
});

/**
 * The builder sidecar (REQ-313, ADR-0004): everything the editor shows that isn't the pack
 * definition, keyed by node id. Never part of a definition, a version's definition or a run.
 */
export const WorkflowUi = z
  .strictObject({
    schema: z.literal(1),
    nodes: z
      .record(NodeId, WorkflowUiNode)
      .refine((n) => Object.keys(n).length <= 1000, { error: 'at most 1000 nodes' }),
    trigger: z.strictObject({ x: Coord, y: Coord, label: Short.optional() }).optional(),
    notes: z.array(WorkflowUiNote).max(200),
    groups: z.array(WorkflowUiGroup).max(200),
    viewport: z.strictObject({ x: Coord, y: Coord, zoom: z.number().min(0.05).max(8) }).optional(),
  })
  .refine((ui) => utf8.encode(JSON.stringify(ui)).length <= WORKFLOW_UI_MAX_BYTES, {
    error: 'the layout is over 448 KiB as JSON',
  });
export type WorkflowUi = z.infer<typeof WorkflowUi>;

/** `PUT /workflows/{id}/builder/ui`; the `If-Match` header carries the revision it replaces. */
export const WorkflowUiRequest = z.strictObject({ ui: WorkflowUi });
export type WorkflowUiRequest = z.infer<typeof WorkflowUiRequest>;

export const WorkflowUiResponse = z.strictObject({
  ui: WorkflowUi,
  /** Send it back as `If-Match` on the next save; 0 when nothing is stored yet. */
  revision: z.int().nonnegative(),
  updated_at: z.string().nullable(),
});
export type WorkflowUiResponse = z.infer<typeof WorkflowUiResponse>;

/**
 * `GET /workflows/{id}/builder` (REQ-313): what the editor opens with, in one call. `ui` lists only
 * nodes the definition still has, so a hand-edited definition never breaks the canvas.
 */
export const BuilderView = WorkflowUiResponse.extend({ workflow: Workflow });
export type BuilderView = z.infer<typeof BuilderView>;

/**
 * `PUT /workflows/{id}/builder/draft` (REQ-314): the autosave body. The definition may be half
 * built, so it only has to be a JSON object here; commit checks it as `PUT /workflows/{id}` does.
 */
export const BuilderDraftRequest = z.strictObject({
  definition: z.record(z.string(), z.unknown()),
  ui: WorkflowUi,
});
export type BuilderDraftRequest = z.infer<typeof BuilderDraftRequest>;

export const BuilderDraft = z.strictObject({
  definition: z.record(z.string(), z.unknown()),
  ui: WorkflowUi,
  /** Send it back as `If-Match` on the next save, commit or discard. */
  revision: z.int().positive(),
  /** True when the workflow changed after this draft started; commit is then a 409. */
  stale: z.boolean(),
  updated_at: z.string(),
});
export type BuilderDraft = z.infer<typeof BuilderDraft>;

export const BuilderDraftResponse = z.strictObject({
  /** Null when nothing is saved; the next save then sends `If-Match: 0`. */
  draft: BuilderDraft.nullable(),
  /**
   * True when committing would take a published workflow back to draft (D-024), so the editor
   * can say so first. False under RELAY_LIVE_EDIT, where the published version keeps serving.
   */
  commit_unpublishes: z.boolean(),
});
export type BuilderDraftResponse = z.infer<typeof BuilderDraftResponse>;

/**
 * `POST /workflows/{id}/builder/draft/compile` (REQ-562): the description compiled into the
 * builder draft. Only the draft changed; the workflow, its versions and its runs did not.
 */
export const DescribedDraftResponse = BuilderDraftResponse.extend({
  explanation: z.string(),
  warnings: z.array(z.string()),
  questions: CompileQuestions.optional(),
  /** "Recorded on <slug>, <date>" when the demo replayed a recorded answer (REQ-551). */
  recorded: z.string().optional(),
});
export type DescribedDraftResponse = z.infer<typeof DescribedDraftResponse>;
