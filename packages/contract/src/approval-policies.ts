import { z } from 'zod';
import { Timestamp } from './common.js';
import { WorkspaceRole } from './roles.js';

/** The most approvals a gate can need, and the most named approvers (REQ-287). */
export const MAX_REQUIRED_APPROVALS = 10;
export const MAX_POLICY_APPROVERS = 50;
/** How long a gate can be set to wait before it expires: one minute to thirty days. */
export const MIN_APPROVAL_EXPIRY_SECONDS = 60;
export const MAX_APPROVAL_EXPIRY_SECONDS = 2_592_000;
/** The shortest reminder interval, so a gate can't page its approvers every minute (REQ-488). */
export const MIN_APPROVAL_REMINDER_SECONDS = 300;
/** Reminders per gate; past this a gate waits quietly until it is decided or expires. */
export const MAX_APPROVAL_REMINDERS = 20;

const UserId = z.string().min(1).max(100);

/** A JSON object; the service checks a form schema against the input_schema grammar. */
const JsonObject = z.record(z.string(), z.unknown());

const ExpiresAfter = z
  .int()
  .min(MIN_APPROVAL_EXPIRY_SECONDS)
  .max(MAX_APPROVAL_EXPIRY_SECONDS)
  .nullable()
  .describe(
    'Seconds a gate waits after it opens; past that the system rejects it and the run ends ' +
      'cancelled with reason approval_expired. Null waits for good.',
  );

const EscalateAfter = z
  .int()
  .min(MIN_APPROVAL_EXPIRY_SECONDS)
  .max(MAX_APPROVAL_EXPIRY_SECONDS)
  .nullable()
  .describe(
    'Seconds a gate waits after it opens before escalation_user_ids may decide it too ' +
      '(REQ-488); shorter than expires_after_seconds when both are set. Null never escalates.',
  );
const EscalationUsers = z
  .array(UserId)
  .max(MAX_POLICY_APPROVERS)
  .refine((ids) => new Set(ids).size === ids.length, 'escalation_user_ids must be unique')
  .describe('Backup approvers who join approver_user_ids once the gate escalates');

const RemindEvery = z
  .int()
  .min(MIN_APPROVAL_REMINDER_SECONDS)
  .max(MAX_APPROVAL_EXPIRY_SECONDS)
  .nullable()
  .describe(
    'Seconds between reminders while the gate waits (REQ-488): each one goes to the ' +
      'notification channels subscribed to run.waiting_approval, at most ' +
      `${String(MAX_APPROVAL_REMINDERS)} per gate. Null sends none.`,
  );

/** A lookup path into the run's input, dot-separated keys or array indexes, at most 8 deep. */
const ASSIGNEE_INPUT_PATH_PATTERN = /^[A-Za-z0-9_]{1,64}(\.[A-Za-z0-9_]{1,64}){0,7}$/;

const AssigneeInputPath = z
  .string()
  .regex(ASSIGNEE_INPUT_PATH_PATTERN)
  .nullable()
  .describe(
    "A path into the run's trigger input, such as manager_email or employee.manager.email, " +
      'whose text is an email (REQ-488). The workspace member with that email decides the gate ' +
      'alongside approver_user_ids. Null for none.',
  );

/** How many people a policy could ever count: its named approvers plus the assignee. */
const reachable = (v: {
  approver_user_ids: readonly string[];
  assignee_input_path: string | null;
}): number => v.approver_user_ids.length + (v.assignee_input_path === null ? 0 : 1);

const FORM_SCHEMA_NOTE =
  'The form each approve or reject must fill in, in the same grammar as usage.input_schema ' +
  '(root type object, at most 8 KB). Omit or null for no form.';

/**
 * A new version of a gate's approval policy (REQ-287). `version` is the version the writer read,
 * 0 for none; the write is refused with 409 if another landed first.
 */
export const PutApprovalPolicyRequest = z
  .strictObject({
    version: z.int().min(0).max(2_147_483_646),
    required_approvals: z.int().min(1).max(MAX_REQUIRED_APPROVALS),
    approver_user_ids: z
      .array(UserId)
      .max(MAX_POLICY_APPROVERS)
      .refine((ids) => new Set(ids).size === ids.length, 'approver_user_ids must be unique')
      .default([]),
    form_schema: JsonObject.nullable().default(null).describe(FORM_SCHEMA_NOTE),
    expires_after_seconds: ExpiresAfter.default(null),
    escalate_after_seconds: EscalateAfter.default(null),
    escalation_user_ids: EscalationUsers.default([]),
    remind_every_seconds: RemindEvery.default(null),
    assignee_input_path: AssigneeInputPath.default(null),
  })
  .refine((v) => reachable(v) === 0 || v.required_approvals <= reachable(v), {
    error:
      'required_approvals can be at most the number of approver_user_ids, plus one with assignee_input_path',
    path: ['required_approvals'],
  })
  .refine((v) => (v.escalate_after_seconds === null) === (v.escalation_user_ids.length === 0), {
    error: 'escalate_after_seconds and escalation_user_ids are set together',
    path: ['escalation_user_ids'],
  })
  // With no named approvers anyone may already decide, so there is nobody to escalate past.
  .refine((v) => v.escalate_after_seconds === null || reachable(v) > 0, {
    error: 'escalation needs approver_user_ids or assignee_input_path to escalate from',
    path: ['escalate_after_seconds'],
  })
  // The input may name nobody here; someone else must still be able to decide.
  .refine(
    (v) =>
      v.assignee_input_path === null ||
      v.approver_user_ids.length > 0 ||
      v.escalation_user_ids.length > 0,
    {
      error: 'assignee_input_path needs approver_user_ids or escalation_user_ids as a fallback',
      path: ['assignee_input_path'],
    },
  )
  .refine(
    (v) =>
      v.assignee_input_path === null ||
      v.required_approvals <= v.approver_user_ids.length ||
      v.escalation_user_ids.length > 0 ||
      v.expires_after_seconds !== null,
    {
      error:
        'a count that needs the assignee also needs escalation_user_ids or expires_after_seconds, in case the input names nobody',
      path: ['required_approvals'],
    },
  )
  .refine(
    (v) =>
      v.escalate_after_seconds === null ||
      v.expires_after_seconds === null ||
      v.escalate_after_seconds < v.expires_after_seconds,
    {
      error: 'escalate_after_seconds must be shorter than expires_after_seconds',
      path: ['escalate_after_seconds'],
    },
  );
export type PutApprovalPolicyRequest = z.infer<typeof PutApprovalPolicyRequest>;

export const ApprovalPolicy = z.strictObject({
  workflow_id: z.string(),
  node_id: z.string(),
  version: z.int().positive(),
  required_approvals: z.int().min(1).max(MAX_REQUIRED_APPROVALS),
  approver_user_ids: z.array(z.string()).describe('Empty: anyone who may decide on the workflow'),
  created_by: z.string(),
  created_at: Timestamp,
  form_schema: JsonObject.nullable().describe(FORM_SCHEMA_NOTE),
  expires_after_seconds: ExpiresAfter,
  escalate_after_seconds: EscalateAfter,
  escalation_user_ids: z.array(z.string()).describe('Empty when the gate never escalates'),
  remind_every_seconds: RemindEvery,
  assignee_input_path: AssigneeInputPath,
});
export type ApprovalPolicy = z.infer<typeof ApprovalPolicy>;

export const ApprovalPolicyList = z.strictObject({
  policies: z.array(ApprovalPolicy).describe("Each gate's newest version, by node id"),
});
export type ApprovalPolicyList = z.infer<typeof ApprovalPolicyList>;

export const ApprovalPolicyParams = z.strictObject({
  workflowId: z.string().min(1).max(100),
  nodeId: z.string().min(1).max(100),
});
export type ApprovalPolicyParams = z.infer<typeof ApprovalPolicyParams>;

export const ApprovalVote = z.strictObject({
  user_id: z.string(),
  role: WorkspaceRole,
  comment: z.string().optional(),
  voted_at: Timestamp,
});

export const ApprovalAnswer = z.strictObject({
  author: z.string().describe('The user id, key id or demo approver that answered'),
  decision: z.enum(['approved', 'rejected']),
  policy_version: z.int().positive(),
  answers: JsonObject,
  answered_at: Timestamp,
});

/** A gate's votes and the policy version its run follows; no policy means one decision decides. */
export const ApprovalVotes = z.strictObject({
  policy_version: z.int().positive().nullable(),
  assignee_user_id: z
    .string()
    .nullable()
    .describe("The member the run's input names under assignee_input_path; null for none"),
  required_approvals: z.int().min(1).max(MAX_REQUIRED_APPROVALS),
  form_schema: JsonObject.nullable(),
  votes: z.array(ApprovalVote),
  answers: z.array(ApprovalAnswer).describe('Form answers, oldest first (REQ-287 part two)'),
});
export type ApprovalVotes = z.infer<typeof ApprovalVotes>;

/** How many members a preview lists; past this it says `truncated`. */
export const MAX_PREVIEW_PEOPLE = 200;

/** Ask who a gate would ask, before any run reaches it (REQ-439). */
export const ApprovalPreviewRequest = z.strictObject({
  input: JsonObject.optional().describe(
    "A sample of the run's trigger input, to resolve assignee_input_path. Omit to leave the " +
      'assignee unresolved.',
  ),
  started_by_user_id: UserId.optional().describe(
    'Who would start the run; with no-self-approval on, that member is left out',
  ),
});
export type ApprovalPreviewRequest = z.infer<typeof ApprovalPreviewRequest>;

export const APPROVAL_PREVIEW_SOURCES = ['named', 'assignee', 'member', 'escalation'] as const;
export const APPROVAL_PREVIEW_EXCLUSIONS = [
  'not_member',
  'disabled',
  'role',
  'self_approval',
] as const;

export const ApprovalPreviewPerson = z.strictObject({
  user_id: z.string(),
  email: z.string().nullable().describe('Null when the id is not a member of the workspace'),
  role: z
    .enum(['viewer', 'approver', 'editor', 'admin', 'owner'])
    .nullable()
    .describe('The role the member holds on this workflow, after grants and project caps'),
  source: z
    .enum(APPROVAL_PREVIEW_SOURCES)
    .describe(
      'named: in approver_user_ids; assignee: named by the sample input; member: anyone who ' +
        'may decide, since the policy names nobody; escalation: joins once the gate escalates',
    ),
  excluded: z
    .enum(APPROVAL_PREVIEW_EXCLUSIONS)
    .nullable()
    .describe('Why this person could not decide; null when they could'),
});
export type ApprovalPreviewPerson = z.infer<typeof ApprovalPreviewPerson>;

export const ApprovalPreview = z.strictObject({
  workflow_id: z.string(),
  node_id: z.string(),
  policy_version: z
    .int()
    .positive()
    .nullable()
    .describe('The newest policy version, which a run started now would follow; null for none'),
  required_approvals: z.int().min(1).max(MAX_REQUIRED_APPROVALS),
  assignee: z
    .strictObject({
      path: z.string(),
      value: z.string().nullable().describe('The text at the path in the sample input'),
      user_id: z.string().nullable().describe('The member that text names; null for nobody'),
    })
    .nullable()
    .describe('Null when the policy has no assignee path or no sample input was given'),
  people: z.array(ApprovalPreviewPerson).describe('Who would be asked, by source, then email'),
  can_decide: z
    .int()
    .min(0)
    .describe('How many of `people` outside escalation could decide before any escalation'),
  enough: z
    .boolean()
    .describe(
      'Whether can_decide reaches required_approvals, so the gate can ever pass; true when ' +
        'truncated, since more people might decide than were counted',
    ),
  truncated: z.boolean(),
});
export type ApprovalPreview = z.infer<typeof ApprovalPreview>;
