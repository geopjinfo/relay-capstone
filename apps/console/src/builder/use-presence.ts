import { useCallback, useEffect, useRef, useState } from 'react';
import type { BuilderPresence } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { leaveBuilder, putBuilderLock, putBuilderPresence } from '../api/endpoints.js';
import { builderPresenceEnabled, useBootFlags } from '../hooks/use-profile.js';

/** Until the first answer names the server's cadence. */
const DEFAULT_HEARTBEAT_MS = 10_000;
/** An edit this recent still counts as editing, so the lock is kept; the server's lock lasts 30 s. */
export const EDITING_MS = 25_000;

export interface PresenceState {
  /** Null until the first answer, or with the flag off. */
  readonly presence: BuilderPresence | null;
  readonly takeOver: () => void;
}

/**
 * Builder presence (REQ-330): a heartbeat while the builder is open, the edit lock claimed while
 * the draft is being changed, and a leave when the page closes. The lock is soft, so nothing here
 * ever stops an edit; the editor only shows what the answer says.
 */
export function useBuilderPresence(workflowId: string, definition: unknown): PresenceState {
  const { client } = useApi();
  const enabled = builderPresenceEnabled(useBootFlags());
  const [presence, setPresence] = useState<BuilderPresence | null>(null);
  const lastEdit = useRef<number | null>(null);
  const first = useRef(definition);
  const lastClaim = useRef(0);
  const busy = useRef(false);

  const send = useCallback(
    (takeOver: boolean): void => {
      if (busy.current && !takeOver) return;
      busy.current = true;
      const editing = lastEdit.current !== null && Date.now() - lastEdit.current < EDITING_MS;
      if (editing || takeOver) lastClaim.current = Date.now();
      const call =
        editing || takeOver
          ? putBuilderLock(client, workflowId, takeOver)
          : putBuilderPresence(client, workflowId);
      call
        .then(setPresence, () => {
          // Presence is a hint: an unreachable api hides the avatars rather than showing stale ones.
          setPresence(null);
        })
        .finally(() => {
          busy.current = false;
        });
    },
    [client, workflowId],
  );

  // The cadence comes from the answer, so the timer restarts once when the first one lands.
  const every = (presence?.heartbeat_seconds ?? 0) * 1_000 || DEFAULT_HEARTBEAT_MS;
  useEffect(() => {
    if (!enabled) return undefined;
    const timer = setInterval(() => {
      send(false);
    }, every);
    return () => {
      clearInterval(timer);
    };
  }, [enabled, send, every]);

  useEffect(() => {
    if (!enabled) return undefined;
    send(false);
    return () => {
      leaveBuilder(client, workflowId).catch(() => {
        // The row ages out in 30 s anyway; a closing page has nowhere to say it failed.
      });
    };
  }, [enabled, client, workflowId, send]);

  // The first edit claims the lock at once, so a second editor hears about it within a beat.
  useEffect(() => {
    if (!enabled || definition === first.current) return;
    lastEdit.current = Date.now();
    if (Date.now() - lastClaim.current > DEFAULT_HEARTBEAT_MS / 2) send(false);
  }, [enabled, definition, send]);

  const takeOver = useCallback(() => {
    lastEdit.current = Date.now();
    send(true);
  }, [send]);

  return { presence: enabled ? presence : null, takeOver };
}
