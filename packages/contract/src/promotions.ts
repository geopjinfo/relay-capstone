import { z } from 'zod';
import { Timestamp } from './common.js';
import { DiffChange } from './versions.js';
import { TriggerDefinition, WorkflowDefinition } from './workflows.js';

/** A deployment's place in the release path, earliest first (REQ-590, D-ENV). */
export const ENVIRONMENTS = ['dev', 'staging', 'prod'] as const;
export const Environment = z.enum(ENVIRONMENTS);
export type Environment = z.infer<typeof Environment>;

/** Whether `to` comes after `from` on the release path, so a promotion may go there. */
export function isLaterEnvironment(from: Environment, to: Environment): boolean {
  return ENVIRONMENTS.indexOf(to) > ENVIRONMENTS.indexOf(from);
}

export const PROMOTION_FORMAT = 'relay.promotion/1';

/**
 * A published definition as it leaves its deployment: no webhook secret (a signing secret is a secrets-store name and travels), and no credential header
 * holding a literal value. Secrets and connections travel as names only.
 */
export const PromotedDefinition = WorkflowDefinition.extend({
  trigger: TriggerDefinition.extend({
    secret: z.never().optional(),
  }),
});
export type PromotedDefinition = z.infer<typeof PromotedDefinition>;

export const PromotionBundle = z.strictObject({
  format: z.literal(PROMOTION_FORMAT),
  source: z.strictObject({
    environment: Environment,
    workflow_id: z.string(),
    version: z.number().int().min(1),
    exported_at: Timestamp,
    exported_by: z
      .string()
      .describe('Who exported it in the source deployment, as its audit names them'),
  }),
  definition: PromotedDefinition,
  definition_sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .describe('The sha256 of the definition as canonical JSON; the target checks it on import'),
  needs: z
    .strictObject({
      secrets: z.array(z.string()),
      connections: z.array(z.string()),
    })
    .describe('Secret and connection names the target must have; credential values never move'),
});
export type PromotionBundle = z.infer<typeof PromotionBundle>;

export const EnvironmentResponse = z.strictObject({
  environment: Environment.nullable().describe('RELAY_ENVIRONMENT, or null when unset'),
});
export type EnvironmentResponse = z.infer<typeof EnvironmentResponse>;

/** A bundle checked against this deployment, before anything is written (REQ-590 part two). */
export const PromotionPreviewRequest = z.strictObject({ bundle: PromotionBundle });
export type PromotionPreviewRequest = z.infer<typeof PromotionPreviewRequest>;

const NameCheck = z.strictObject({ name: z.string(), present: z.boolean() });

export const PromotionPreview = z.strictObject({
  workflow_id: z.string(),
  from_environment: Environment,
  to_environment: Environment,
  serving_version: z
    .number()
    .int()
    .min(1)
    .nullable()
    .describe(
      'The version serving here now, null when the workflow is new; publish sends it back as expected_version',
    ),
  changes: z
    .array(DiffChange)
    .describe('From the serving version, or from nothing for a new workflow'),
  needs: z.strictObject({ secrets: z.array(NameCheck), connections: z.array(NameCheck) }),
  managed_in_git: z
    .boolean()
    .describe('Linked to a Git file here, so publish is refused; deploy the file instead'),
  needs_webhook_secret: z
    .boolean()
    .describe('A new webhook workflow: publish needs webhook_secret'),
  ready: z.boolean().describe('Every name is present and nothing above blocks publish'),
});
export type PromotionPreview = z.infer<typeof PromotionPreview>;

export const PromotionPublishRequest = z.strictObject({
  bundle: PromotionBundle,
  expected_version: z
    .number()
    .int()
    .min(1)
    .nullable()
    .describe("The preview's serving_version; a different one now is 409 workflow_changed"),
  webhook_secret: z
    .string()
    .min(16)
    .max(256)
    .optional()
    .describe("This deployment's webhook secret; without it a webhook keeps the one stored here"),
});
export type PromotionPublishRequest = z.infer<typeof PromotionPublishRequest>;
