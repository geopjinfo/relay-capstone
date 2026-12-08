import { z } from 'zod';
import { Timestamp } from './common.js';

/** The checked-in templates `POST /examples` loads as drafts (REQ-346), in load order. */
export const EXAMPLE_TEMPLATES = [
  'wf_refund_once',
  'wf_triage_guarded',
  'wf_incident_rollback',
] as const;

export const ExampleWorkflow = z.object({
  workflow_id: z.string(),
  template_id: z.string(),
  name: z.string(),
  status: z.enum(['draft', 'published']),
  loaded_at: Timestamp,
});
export type ExampleWorkflow = z.infer<typeof ExampleWorkflow>;

export const ExampleList = z.object({ examples: z.array(ExampleWorkflow) });
export type ExampleList = z.infer<typeof ExampleList>;

export const ExampleLoadResponse = z.object({
  /** Only the examples this call created; a template already loaded is listed in `skipped`. */
  loaded: z.array(
    z.object({
      workflow_id: z.string(),
      template_id: z.string(),
      // Set only when Relay chose the example's webhook secret, so the caller sees it once.
      webhook_secret: z.string().nullable(),
    }),
  ),
  skipped: z.array(z.string()).describe('Template ids already loaded in this workspace'),
  unavailable: z
    .array(z.string())
    .describe('Template ids this deployment does not serve, since a flag they need is off'),
});
export type ExampleLoadResponse = z.infer<typeof ExampleLoadResponse>;

/** Why removal kept an example: someone published, ran or changed it, or attached settings to it. */
export const ExampleKeptReason = z.enum(['published', 'has_runs', 'edited', 'configured']);
export type ExampleKeptReason = z.infer<typeof ExampleKeptReason>;

export const ExampleRemoveResponse = z.object({
  removed: z.array(z.string()),
  kept: z.array(z.object({ workflow_id: z.string(), reason: ExampleKeptReason })),
});
export type ExampleRemoveResponse = z.infer<typeof ExampleRemoveResponse>;
