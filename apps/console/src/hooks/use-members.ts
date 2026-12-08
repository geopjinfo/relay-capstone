import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  InviteCreated,
  InviteWrite,
  WorkspaceMember,
  WorkspaceMembers,
  WorkspaceRole,
} from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { queryKeys } from './query-keys.js';

const MEMBERS = '/workspace/members';

export type MemberChange = { member: WorkspaceMember; role: WorkspaceRole | null };

/** The workspace roster (REQ-435); admins and owners only, so a 403 is an answer, not a fault. */
export function useMembers(enabled = true) {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.members(),
    enabled,
    queryFn: async ({ signal }) =>
      (await client.request<WorkspaceMembers>(MEMBERS, { signal, cookieOnly: true })).body,
  });
}

/** A role change, or removal when `role` is null; `done` runs once the roster and audit reread. */
export function useMemberChange(done: (change: MemberChange) => void) {
  const { client } = useApi();
  const cache = useQueryClient();
  return useMutation({
    mutationFn: async ({ member, role }: MemberChange) => {
      const path = `${MEMBERS}/${encodeURIComponent(member.user_id)}`;
      await client.request(
        path,
        role === null
          ? { method: 'DELETE', cookieOnly: true }
          : { method: 'PATCH', body: { role }, cookieOnly: true },
      );
    },
    onSuccess: async (_data, change) => {
      await Promise.all([
        cache.invalidateQueries({ queryKey: queryKeys.members() }),
        cache.invalidateQueries({ queryKey: queryKeys.audit() }),
      ]);
      done(change);
    },
  });
}

/**
 * Issues an invitation. `visit` is read when the request starts, and `received` gets the token
 * with that visit before the audit reread, so the page shows it only to the visit that asked.
 */
export function useInviteMember<Visit>(
  visit: () => Visit,
  received: (invite: InviteCreated, sentDuring: Visit) => void,
) {
  const { client } = useApi();
  const cache = useQueryClient();
  return useMutation({
    mutationFn: async (body: InviteWrite) => {
      const sentDuring = visit();
      const { body: invite } = await client.request<InviteCreated>('/workspace/invites', {
        method: 'POST',
        body,
        cookieOnly: true,
      });
      received(invite, sentDuring);
    },
    onSuccess: () => cache.invalidateQueries({ queryKey: queryKeys.audit() }),
  });
}
