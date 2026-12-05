import { z } from 'zod';

const name = z.string().trim().min(1).max(120);
export const ProjectId = z.string().startsWith('prj_');
export const ProjectParams = z.strictObject({ projectId: ProjectId });
export const HierarchyNameWrite = z.strictObject({ name });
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
  is_default: z.boolean(),
});
export const Projects = z.strictObject({ projects: z.array(Project) });
export type Organization = z.infer<typeof Organization>;
export type Workspace = z.infer<typeof Workspace>;
export type Project = z.infer<typeof Project>;
export type Projects = z.infer<typeof Projects>;
