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
export function useMembers() {
  const { client } = useApi();
  return useQuery({
    queryKey: queryKeys.members(),
    queryFn: async ({ signal }) =>
      (await client.request<WorkspaceMembers>(MEMBERS, { signal, cookieOnly: true })).body,
  });
}

/** A role change, or removal when `role` is null; the audit log rereads either way. */
export function useMemberChange() {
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
    onSuccess: () =>
      Promise.all([
        cache.invalidateQueries({ queryKey: queryKeys.members() }),
        cache.invalidateQueries({ queryKey: queryKeys.audit() }),
      ]),
  });
}

/**
 * Issues an invitation. `received` runs with the token before the audit reread, and the page
 * decides there whether it may still show it.
 */
export function useInviteMember(received: (invite: InviteCreated) => void) {
  const { client } = useApi();
  const cache = useQueryClient();
  return useMutation({
    mutationFn: async (body: InviteWrite) => {
      const { body: invite } = await client.request<InviteCreated>('/workspace/invites', {
        method: 'POST',
        body,
        cookieOnly: true,
      });
      received(invite);
    },
    onSuccess: () => cache.invalidateQueries({ queryKey: queryKeys.audit() }),
  });
}
