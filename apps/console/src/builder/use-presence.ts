import { useCallback, useEffect, useRef, useState } from 'react';
import type { BuilderPresence } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { ApiError } from '../api/api-fetch.js';
import { leaveBuilder, putBuilderLock, putBuilderPresence } from '../api/endpoints.js';
import { builderPresenceEnabled, useBootFlags } from '../hooks/use-profile.js';

/** Until the first answer names the server's cadence. */
const DEFAULT_HEARTBEAT_MS = 10_000;
/** An edit this recent still counts as editing, so the lock is kept; the server's lock lasts 30 s. */
export const EDITING_MS = 25_000;

/**
 * What a beat sends: a lock claim while the last edit is recent and the caller may edit, else a
 * plain heartbeat. A take-over always claims.
 */
export function beatKind(
  now: number,
  lastEdit: number | null,
  canLock: boolean,
  takeOver: boolean,
): 'lock' | 'presence' {
  if (!canLock) return 'presence';
  if (takeOver) return 'lock';
  return lastEdit !== null && now - lastEdit < EDITING_MS ? 'lock' : 'presence';
}

export interface PresenceState {
  /** False with the flag off: the builder shows nothing and sends nothing. */
  readonly enabled: boolean;
  /** Null until the first answer, and after a failed one. */
  readonly presence: BuilderPresence | null;
  /** False once the api refused this caller the lock (workflows:read only): no take-over. */
  readonly mayEdit: boolean;
  readonly takeOver: () => void;
}

/**
 * Builder presence (REQ-330): a heartbeat while the builder is open, the edit lock claimed while
 * the draft is being changed, and a leave when the page or the builder closes. The lock is soft,
 * so nothing here ever stops an edit; the editor only shows what the answer says.
 */
export function useBuilderPresence(workflowId: string, definition: unknown): PresenceState {
  const { client } = useApi();
  const enabled = builderPresenceEnabled(useBootFlags());
  const [presence, setPresence] = useState<BuilderPresence | null>(null);
  const lastEdit = useRef<number | null>(null);
  const lastClaim = useRef(0);
  // A viewer without workflows:write gets a 403 on the lock; it stays a plain viewer after that.
  const canLock = useRef(true);
  const [mayEdit, setMayEdit] = useState(true);
  // Answers can land out of order (a take-over overtaking a beat); only the newest one counts.
  const sentSeq = useRef(0);
  const shownSeq = useRef(0);
  const open = useRef(false);

  const send = useCallback(
    (takeOver: boolean): void => {
      const now = Date.now();
      const kind = beatKind(now, lastEdit.current, canLock.current, takeOver);
      if (kind === 'lock') lastClaim.current = now;
      const seq = (sentSeq.current += 1);
      const call =
        kind === 'lock'
          ? putBuilderLock(client, workflowId, takeOver)
          : putBuilderPresence(client, workflowId);
      call.then(
        (answer) => {
          if (!open.current || seq < shownSeq.current) return;
          shownSeq.current = seq;
          setPresence(answer);
        },
        (error: unknown) => {
          if (kind === 'lock' && error instanceof ApiError && error.status === 403) {
            // Not a failure of presence: this caller may only view. The next beat is a heartbeat.
            canLock.current = false;
            setMayEdit(false);
            return;
          }
          if (!open.current || seq < shownSeq.current) return;
          shownSeq.current = seq;
          // Presence is a hint: an unreachable api hides the avatars rather than showing stale ones.
          setPresence(null);
        },
      );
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
    open.current = true;
    send(false);
    const leave = (): void => {
      leaveBuilder(client, workflowId).catch(() => {
        // The row ages out in 30 s anyway; a closing page has nowhere to say it failed.
      });
    };
    // Closing or reloading the tab never unmounts React, so say goodbye on pagehide too.
    const hide = (): void => {
      leave();
    };
    // Back from the back/forward cache: the leave already went, so say hello again.
    const show = (event: PageTransitionEvent): void => {
      if (event.persisted) send(false);
    };
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', show);
    return () => {
      open.current = false;
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', show);
      leave();
    };
  }, [enabled, client, workflowId, send]);

  // Every change after the first render is an edit, Undo included. The first one claims the lock
  // at once, so a second editor hears about it within a beat.
  const seen = useRef(definition);
  useEffect(() => {
    if (!enabled || definition === seen.current) return;
    seen.current = definition;
    lastEdit.current = Date.now();
    // A viewer refused the lock just waits for the next beat; nothing to claim.
    if (canLock.current && Date.now() - lastClaim.current > every / 2) send(false);
  }, [enabled, definition, send, every]);

  const takeOver = useCallback(() => {
    lastEdit.current = Date.now();
    send(true);
  }, [send]);

  return { enabled, presence: enabled ? presence : null, mayEdit, takeOver };
}
