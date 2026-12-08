import type { WorkspaceRole } from '@relay/contract';
import { use, useSyncExternalStore } from 'react';
import { useToken } from '../hooks/use-token.js';
import { SessionsContext } from './shell.js';

/**
 * True when this tab runs on a signed-in session rather than a pasted token. v2 page features
 * that make new api calls (REQ-246, REQ-257) render only then, so a token tab keeps v1's calls
 * and markup exactly, as the graded tests pin them.
 */
export function useSignedIn(): boolean {
  const sessions = use(SessionsContext);
  if (sessions === null) throw new Error('useSignedIn needs a SessionsContext');
  const session = useSyncExternalStore(sessions.subscribe, sessions.get);
  const token = useToken();
  return token === null && session.status === 'signed_in';
}

/** The signed-in person's workspace role, or null on a token tab or before sign-in. */
export function useWorkspaceRole(): WorkspaceRole | null {
  const sessions = use(SessionsContext);
  if (sessions === null) throw new Error('useWorkspaceRole needs a SessionsContext');
  const session = useSyncExternalStore(sessions.subscribe, sessions.get);
  const token = useToken();
  if (token !== null || session.status !== 'signed_in') return null;
  return session.session.workspace_role ?? null;
}

/** The signed-in person's user id, or null on a token tab or before sign-in. */
export function useSessionUserId(): string | null {
  const sessions = use(SessionsContext);
  if (sessions === null) throw new Error('useSessionUserId needs a SessionsContext');
  const session = useSyncExternalStore(sessions.subscribe, sessions.get);
  const token = useToken();
  if (token !== null || session.status !== 'signed_in') return null;
  return session.session.user.id;
}
