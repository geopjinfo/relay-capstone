import { useMutation, type UseMutationResult } from '@tanstack/react-query';
import type {
  SaveWorkspaceTemplateRequest,
  TemplatePreview,
  TemplatePreviewRequest,
  WorkspaceTemplate,
} from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { previewWorkspaceTemplate, saveWorkspaceTemplate } from '../api/endpoints.js';

/** The preview of a workflow as a template; it writes nothing (REQ-345). */
export function useTemplatePreview(
  workflowId: string,
): UseMutationResult<TemplatePreview, unknown, TemplatePreviewRequest> {
  const { client } = useApi();
  return useMutation({
    mutationFn: (body: TemplatePreviewRequest) =>
      previewWorkspaceTemplate(client, workflowId, body),
  });
}

/** Saves exactly the previewed template, named by the preview's hash (REQ-345). */
export function useSaveWorkspaceTemplate(): UseMutationResult<
  WorkspaceTemplate,
  unknown,
  SaveWorkspaceTemplateRequest
> {
  const { client } = useApi();
  return useMutation({
    mutationFn: (body: SaveWorkspaceTemplateRequest) => saveWorkspaceTemplate(client, body),
  });
}
