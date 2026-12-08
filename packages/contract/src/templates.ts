import { z } from 'zod';
import { RedactedDefinition, Workflow } from './workflows.js';

/** Ids the template list and routes accept: a manifest directory's name (REQ-340). */
const TemplateId = z.string().regex(/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/);

export const TemplateParams = z.strictObject({ templateId: TemplateId });
export type TemplateParams = z.infer<typeof TemplateParams>;

/** `GET /templates` filters (REQ-341). All optional; each one narrows the list. */
export const TemplateListQuery = z.strictObject({
  q: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .describe('Only templates whose name or description contains this text, case ignored'),
  trigger: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,63}$/)
    .optional()
    .describe('Only templates started by this trigger type'),
  uses: z
    .string()
    .regex(/^[a-z][a-z0-9_]{0,63}$/)
    .optional()
    .describe('Only templates with at least one step of this node type'),
});
export type TemplateListQuery = z.infer<typeof TemplateListQuery>;

const TemplateFieldView = z.strictObject({
  label: z.string(),
  pointer: z.string().describe('RFC 6901 pointer into the definition'),
});

const TemplateSampleView = z.strictObject({
  name: z.string(),
  expected_status: z.enum(['succeeded', 'failed', 'cancelled']),
});

export const TemplateSummary = z.strictObject({
  id: TemplateId,
  name: z.string(),
  description: z.string().nullable(),
  why: z.string().nullable().describe('What Relay guarantees in this flow, in one paragraph'),
  trigger_type: z.string(),
  step_count: z.int(),
  step_types: z.array(z.string()).describe('Each node type the template uses, once, sorted'),
  fields: z.array(TemplateFieldView).describe('The values the use-template form asks for'),
  samples: z.array(TemplateSampleView),
  showcase: z
    .strictObject({
      rank: z.int().min(1).max(3).describe('1 leads'),
      story: z.string().describe('One paragraph on what the template shows'),
    })
    .nullable()
    .describe('Set on the showcase templates the gallery and landing page lead with (REQ-507)'),
  source: z
    .literal('workspace')
    .optional()
    .describe(
      'Set on a template a member saved in this workspace (REQ-345); absent on the ones the deployment ships',
    ),
});
export type TemplateSummary = z.infer<typeof TemplateSummary>;

export const TemplateList = z.strictObject({ templates: z.array(TemplateSummary) });
export type TemplateList = z.infer<typeof TemplateList>;

/** `GET /templates/{templateId}`: the summary and the definition, its secrets as placeholders. */
export const TemplateDetail = TemplateSummary.extend({ definition: RedactedDefinition });
export type TemplateDetail = z.infer<typeof TemplateDetail>;

/** `POST /templates/{templateId}/simulate`: one of the template's own samples, by name. */
export const TemplateSimulateRequest = z.strictObject({ sample: z.string().min(1).max(200) });
export type TemplateSimulateRequest = z.infer<typeof TemplateSimulateRequest>;

/** `POST /templates/{templateId}/instantiate` (REQ-341): a new draft workflow, never published. */
/** A webhook secret a caller chooses: long enough that guessing it is not practical. */
export const TemplateWebhookSecret = z.string().min(16).max(256);

export const TemplateInstantiateRequest = z.strictObject({
  id: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,59}$/)
    .optional()
    .describe('The new workflow id; the template id when left out. Taken ids get _2, _3 and on'),
  name: z.string().trim().min(1).max(200).optional().describe("The template's name when left out"),
  values: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('New values by pointer: only the pointers the template lists in `fields`'),
  webhook_secret: TemplateWebhookSecret.optional().describe(
    'A webhook trigger secret; a random one is set when left out',
  ),
});
export type TemplateInstantiateRequest = z.infer<typeof TemplateInstantiateRequest>;

/** The draft made from a template, and the webhook secret when Relay chose it: shown this once. */
export const TemplateInstantiateResponse = z.strictObject({
  workflow: Workflow,
  webhook_secret: z
    .string()
    .nullable()
    .describe('The generated webhook trigger secret, only when Relay chose it; null otherwise'),
});
export type TemplateInstantiateResponse = z.infer<typeof TemplateInstantiateResponse>;
