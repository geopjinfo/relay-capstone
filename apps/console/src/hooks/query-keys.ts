/** Every cache key in one place, so a mutation can invalidate by prefix (REQ-036). */
export const queryKeys = {
  workflows: () => ['workflows'] as const,
  workflow: (workflowId: string) => ['workflows', workflowId] as const,
};
