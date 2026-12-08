import { z } from 'zod';
import { Timestamp } from './common.js';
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
