import { z } from 'zod';
import { Timestamp } from './common.js';
import { TemplateManifest } from './template-manifest.js';

/** How many templates one workspace keeps (REQ-345). */
export const WORKSPACE_TEMPLATES_MAX = 100;
/** A saved manifest's limit, in bytes of its JSON. */
export const WORKSPACE_TEMPLATE_BYTES = 256 * 1024;
/** How many of a workflow's trigger samples a preview turns into template samples. */
export const WORKSPACE_TEMPLATE_SAMPLES_MAX = 5;

const TemplateId = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/, { error: 'must be lower case words joined by - or _' });

export const WorkspaceTemplateParams = z.strictObject({ templateId: TemplateId });
export type WorkspaceTemplateParams = z.infer<typeof WorkspaceTemplateParams>;

/** One thing the preview changed on the way from workflow to template. */
export const TemplateChange = z.object({
  /** `secret_stripped`: a pointer into the definition; `sample_anonymised`: into the sample. */
  kind: z.enum(['secret_stripped', 'sample_anonymised']),
  sample: z.string().nullable(),
  pointer: z.string(),
});
export type TemplateChange = z.infer<typeof TemplateChange>;

export const TemplatePreviewRequest = z.strictObject({
  template_id: TemplateId,
  name: z.string().trim().min(1).max(200).optional(),
});
export type TemplatePreviewRequest = z.infer<typeof TemplatePreviewRequest>;

export const TemplatePreview = z.object({
  manifest: TemplateManifest,
  changes: z.array(TemplateChange),
  /** Samples the simulator couldn't turn into a template sample, by name, with why. */
  left_out: z.array(z.object({ sample: z.string(), reason: z.string() })),
  /** Send this back to save exactly what this preview shows. */
  preview_sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type TemplatePreview = z.infer<typeof TemplatePreview>;

export const SaveWorkspaceTemplateRequest = z.strictObject({
  workflow_id: z.string().min(1).max(255),
  template_id: TemplateId,
  name: z.string().trim().min(1).max(200).optional(),
  preview_sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type SaveWorkspaceTemplateRequest = z.infer<typeof SaveWorkspaceTemplateRequest>;

export const WorkspaceTemplateSummary = z.object({
  id: z.string(),
  name: z.string(),
  source_workflow_id: z.string(),
  created_by: z.string().nullable(),
  created_at: Timestamp,
});
export type WorkspaceTemplateSummary = z.infer<typeof WorkspaceTemplateSummary>;

export const WorkspaceTemplate = WorkspaceTemplateSummary.extend({ manifest: TemplateManifest });
export type WorkspaceTemplate = z.infer<typeof WorkspaceTemplate>;

export const WorkspaceTemplateList = z.object({ templates: z.array(WorkspaceTemplateSummary) });
export type WorkspaceTemplateList = z.infer<typeof WorkspaceTemplateList>;
