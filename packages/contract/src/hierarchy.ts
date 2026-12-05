import { z } from 'zod';

const name = z.string().trim().min(1).max(120);
export const ProjectId = z.string().startsWith('prj_');
export const ProjectParams = z.strictObject({ projectId: ProjectId });
export const HierarchyNameWrite = z.strictObject({ name });
/** A new project goes at the root unless it names a parent (REQ-451). */
export const ProjectCreate = z.strictObject({ name, parent_id: ProjectId.optional() });
/** Rename, move, or both; `parent_id: null` moves to the root. An empty body is a 400. */
export const ProjectUpdate = z.strictObject({
  name: name.optional(),
  parent_id: ProjectId.nullable().optional(),
});
export const WorkflowProjectWrite = z.strictObject({ project_id: ProjectId });

export const Organization = z.strictObject({ id: z.string(), name: z.string() });
export const Workspace = z.strictObject({
  id: z.string(),
  org_id: z.string(),
  name: z.string(),
});
export const Project = z.strictObject({
  id: ProjectId,
  workspace_id: z.string(),
  name: z.string(),
  parent_id: ProjectId.nullable(),
  is_default: z.boolean(),
});
export const Projects = z.strictObject({ projects: z.array(Project) });
export type Organization = z.infer<typeof Organization>;
export type Workspace = z.infer<typeof Workspace>;
export type Project = z.infer<typeof Project>;
export type Projects = z.infer<typeof Projects>;
export type ProjectCreate = z.infer<typeof ProjectCreate>;
export type ProjectUpdate = z.infer<typeof ProjectUpdate>;
