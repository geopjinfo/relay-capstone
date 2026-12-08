import { useCallback, useEffect, useRef, useState } from 'react';
import type { WorkflowUi } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { ApiError } from '../api/api-fetch.js';
import { getBuilderView, saveBuilderUi } from '../api/endpoints.js';

/** Quiet time after the last change before the layout is saved. */
export const LAYOUT_SAVE_DELAY_MS = 800;

export type LayoutSaveState = 'idle' | 'saving' | 'saved' | 'failed';

/**
 * Saves the builder layout (REQ-326 part three, D-1636): debounced, one save at a time, each at
 * the revision the last one returned. A stale revision (another tab saved) reads the current one
 * and saves this layout over it once: the layout is presentation, so the latest edit wins.
 */
export function useLayoutSave(
  workflowId: string,
  startRevision: number | null,
  onFailed: (message: string) => void,
): {
  readonly state: LayoutSaveState;
  readonly error: string | null;
  /** Saves what `build` returns once changes pause; null `startRevision` saves nothing. */
  readonly save: (build: () => WorkflowUi) => void;
} {
  const { client } = useApi();
  const revision = useRef(startRevision);
  const pending = useRef<(() => WorkflowUi) | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const busy = useRef(false);
  const alive = useRef(true);
  const failed = useRef(onFailed);
  useEffect(() => {
    failed.current = onFailed;
  });
  const [state, setState] = useState<LayoutSaveState>('idle');
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(async (): Promise<void> => {
    if (busy.current) return;
    busy.current = true;
    const take = (): (() => WorkflowUi) | null => {
      const build = pending.current;
      pending.current = null;
      return build;
    };
    // A change made while a save is out goes next, in the same loop.
    for (let build = take(); build !== null && revision.current !== null; build = take()) {
      if (alive.current) setState('saving');
      const ui = build();
      try {
        try {
          revision.current = (
            await saveBuilderUi(client, workflowId, ui, revision.current)
          ).revision;
        } catch (e) {
          if (!(e instanceof ApiError) || e.code !== 'revision_conflict') throw e;
          revision.current = (await getBuilderView(client, workflowId)).revision;
          revision.current = (
            await saveBuilderUi(client, workflowId, ui, revision.current)
          ).revision;
        }
        if (alive.current) {
          setState('saved');
          setError(null);
        }
      } catch (e) {
        if (alive.current) {
          const message = e instanceof Error ? e.message : String(e);
          setState('failed');
          setError(message);
          failed.current(message);
        }
      }
    }
    busy.current = false;
  }, [client, workflowId]);

  const save = useCallback(
    (build: () => WorkflowUi): void => {
      if (revision.current === null) return;
      pending.current = build;
      clearTimeout(timer.current);
      timer.current = setTimeout(() => void run(), LAYOUT_SAVE_DELAY_MS);
    },
    [run],
  );

  // Leaving the builder saves a waiting change at once rather than dropping it.
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      clearTimeout(timer.current);
      void run();
    };
  }, [run]);

  return { state, error, save };
}
