import { z } from 'zod';
import { Timestamp } from './common.js';
import { AuditEvent } from './audit.js';
import { RISK_LEVELS } from './workflow-risk.js';

/** Every warning the security page can raise (REQ-600), in the order the page lists kinds. */
export const POSTURE_WARNING_CODES = [
  'demo_token_accepted',
  'approval_path_missing',
  'approval_already_used',
  'ai_input_unguarded',
  'admin_without_mfa',
  'webhook_unsigned',
  'api_key_unused',
  'api_key_old',
  'secret_never_rotated',
] as const;
export type PostureWarningCode = (typeof POSTURE_WARNING_CODES)[number];

export const POSTURE_SEVERITIES = ['high', 'medium', 'low'] as const;
export type PostureSeverity = (typeof POSTURE_SEVERITIES)[number];

export const POSTURE_TARGET_TYPES = ['platform', 'workflow', 'user', 'api_key', 'secret'] as const;

/** Fixed thresholds, so the same data always gives the same warnings (D-1575). */
export const POSTURE_KEY_UNUSED_DAYS = 90;
export const POSTURE_KEY_ROTATION_DAYS = 365;
export const POSTURE_SECRET_ROTATION_DAYS = 180;
export const POSTURE_EVENT_DAYS = 7;
export const POSTURE_HIGHLIGHT_DAYS = 30;
export const POSTURE_EVENT_MAX = 20;
/** Published workflows checked per read; past this the response says `truncated`. */
export const POSTURE_WORKFLOW_MAX = 1_000;

/** An owner's or admin's acceptance of one warning (REQ-602). */
export const SecurityAcceptance = z.object({
  id: z.string(),
  code: z.enum(POSTURE_WARNING_CODES),
  subject: z
    .string()
    .describe('The target, version and path accepted; a change to any is a new warning'),
  reason: z.string(),
  review_at: Timestamp.nullable().describe('When the warning is raised again; null for never'),
  accepted_by: z.string().describe('The user or API key id that accepted it'),
  accepted_at: Timestamp,
});
export type SecurityAcceptance = z.infer<typeof SecurityAcceptance>;

export const SecurityAcceptanceList = z.object({ acceptances: z.array(SecurityAcceptance) });
export type SecurityAcceptanceList = z.infer<typeof SecurityAcceptanceList>;

export const AcceptRiskRequest = z.strictObject({
  code: z.enum(POSTURE_WARNING_CODES),
  target_type: z.enum(POSTURE_TARGET_TYPES),
  target_id: z.string().min(1).max(255).nullable(),
  version: z.int().min(1).nullable(),
  path: z.string().min(1).max(200).nullable(),
  reason: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .describe('Why the risk is accepted; shown with the warning'),
  review_at: Timestamp.optional().describe('Raise the warning again at this time; in the future'),
});
export type AcceptRiskRequest = z.infer<typeof AcceptRiskRequest>;

export const PostureWarning = z.object({
  code: z.enum(POSTURE_WARNING_CODES),
  severity: z.enum(POSTURE_SEVERITIES),
  target_type: z.enum(POSTURE_TARGET_TYPES),
  target_id: z
    .string()
    .nullable()
    .describe('The workflow, user, key or secret; null for the platform'),
  /** The workflow version the warning was read from; null for anything else. */
  version: z.int().min(1).nullable(),
  /** Where in the definition, such as `nodes.3`; null outside a definition. */
  path: z.string().nullable(),
  message: z.string(),
  fix: z
    .string()
    .regex(/^#\//, 'must be a console link')
    .describe('The console page that fixes it'),
  acceptance: SecurityAcceptance.nullable().describe(
    'A live acceptance whose review date has not passed; the warning stays listed with it',
  ),
});
export type PostureWarning = z.infer<typeof PostureWarning>;

export const SecurityPostureResponse = z.object({
  at: Timestamp.describe('When the warnings were read'),
  warnings: z.array(PostureWarning).describe('Most severe first'),
  workflow_risks: z
    .array(
      z.object({
        workflow_id: z.string(),
        version: z.int().min(1),
        level: z.enum(RISK_LEVELS),
        score: z.int().min(0),
      }),
    )
    .describe('Each published workflow checked, highest score first (REQ-601)'),
  truncated: z
    .boolean()
    .describe(
      `More than ${String(POSTURE_WORKFLOW_MAX)} published workflows; the rest were not checked`,
    ),
  security_events: z
    .array(AuditEvent)
    .max(POSTURE_EVENT_MAX)
    .describe(
      `Refused or failed sign-ins in the last ${String(POSTURE_EVENT_DAYS)} days, newest first`,
    ),
  audit_highlights: z
    .array(AuditEvent)
    .max(POSTURE_EVENT_MAX)
    .describe(
      `Member, key, secret, webhook and platform changes and any denied action in the last ` +
        `${String(POSTURE_HIGHLIGHT_DAYS)} days, newest first`,
    ),
});
export type SecurityPostureResponse = z.infer<typeof SecurityPostureResponse>;
