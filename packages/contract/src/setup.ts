import * as z from 'zod/mini';

const WorkspaceName = z.string().check(z.trim(), z.minLength(1), z.maxLength(120));
const Version = z.int().check(z.minimum(0), z.maximum(2_147_483_647));
const WriteVersion = Version.check(z.maximum(2_147_483_646));
const WorkflowChoice = z.enum(['showcase', 'blank']);
export type WorkflowChoice = z.infer<typeof WorkflowChoice>;

export const SetupState = z.strictObject({
  name: WorkspaceName,
  step: z.enum(['name', 'sign_in', 'invite', 'workflow', 'complete']),
  paused: z.boolean(),
  workflow_id: z.nullable(z.string()),
});
export type SetupState = z.infer<typeof SetupState>;

export const SetupResponse = z.strictObject({
  name: WorkspaceName,
  progress: z.nullable(z.extend(z.omit(SetupState, { name: true }), { version: Version })),
});
export type SetupResponse = z.infer<typeof SetupResponse>;

export const SetupWrite = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('name'), version: WriteVersion, name: WorkspaceName }),
  z.strictObject({ action: z.literal('check_sign_in'), version: WriteVersion }),
  z.strictObject({ action: z.literal('continue'), version: WriteVersion }),
  z.strictObject({ action: z.literal('back'), version: WriteVersion }),
  z.strictObject({ action: z.literal('finish'), version: WriteVersion, choice: WorkflowChoice }),
  z.strictObject({ action: z.literal('skip'), version: WriteVersion }),
  z.strictObject({ action: z.literal('resume'), version: WriteVersion }),
]);
export type SetupWrite = z.infer<typeof SetupWrite>;

export const SetupInviteReceipt = z.object({
  token: z.string().check(z.regex(/^rly_inv_[A-Za-z0-9_-]{43}$/)),
  expires_at: z.iso.datetime(),
});
export type SetupInviteReceipt = z.infer<typeof SetupInviteReceipt>;
