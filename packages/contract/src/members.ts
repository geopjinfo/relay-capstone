import { z } from 'zod';
import { WorkspaceRole } from './roles.js';

export const MemberParams = z.strictObject({
  userId: z.string().min(5).max(128).startsWith('usr_'),
});
export const MemberRoleWrite = z.strictObject({ role: WorkspaceRole });
export const WorkspaceMember = z.strictObject({
  user_id: MemberParams.shape.userId,
  email: z.string(),
  role: WorkspaceRole,
});
export type WorkspaceMember = z.infer<typeof WorkspaceMember>;

export const WorkspaceMembers = z.strictObject({
  current_user_id: MemberParams.shape.userId,
  members: z.array(WorkspaceMember),
});
export type WorkspaceMembers = z.infer<typeof WorkspaceMembers>;

export const InviteWrite = z.strictObject({
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  role: WorkspaceRole,
});
export type InviteWrite = z.infer<typeof InviteWrite>;

export const InviteToken = z.string().regex(/^rly_inv_[A-Za-z0-9_-]{43}$/);
export const InviteAccept = z.strictObject({ token: InviteToken });
export const InviteCreated = z.strictObject({
  id: z.string(),
  token: InviteToken,
  expires_at: z.iso.datetime(),
});
export type InviteCreated = z.infer<typeof InviteCreated>;
