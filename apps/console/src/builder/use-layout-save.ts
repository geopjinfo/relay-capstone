import { useCallback, useEffect, useRef } from 'react';
import type { WorkflowUi } from '@relay/contract';
import { useApi } from '../api/api-context.js';
import { ApiError } from '../api/api-fetch.js';
import { getBuilderView, saveBuilderUi } from '../api/endpoints.js';

/** Quiet time after the last change before the layout is saved. */
export const LAYOUT_SAVE_DELAY_MS = 800;

/** The sidecar's own node cap (REQ-313). */
const MAX_UI_NODES = 1_000;
/** The sidecar's byte cap, WORKFLOW_UI_MAX_BYTES in the contract (REQ-313). */
const MAX_UI_BYTES = 448 * 1_024;
const utf8 = new TextEncoder();

class LayoutTooLarge extends Error {}

/** The layout as built, or LayoutTooLarge when the api would refuse it. */
function fits(ui: WorkflowUi): WorkflowUi {
  const tooLarge = layoutTooLarge(ui);
  if (tooLarge !== null) throw new LayoutTooLarge(tooLarge);
  return ui;
}

/** Why the api would refuse this layout, before sending it; null when it fits. */
export function layoutTooLarge(ui: WorkflowUi): string | null {
  if (Object.keys(ui.nodes).length > MAX_UI_NODES) {
    return `it has more than ${String(MAX_UI_NODES)} steps`;
  }
  if (utf8.encode(JSON.stringify(ui)).length > MAX_UI_BYTES) return 'it is over 448 KiB';
  return null;
}

/**
 * Saves the builder layout (REQ-326 part three, D-1636), debounced and one at a time. `build`
 * gets the layout as last stored, so a stale revision re-reads it and builds over that once.
 */
export function useLayoutSave(
  workflowId: string,
  start: { readonly ui: WorkflowUi; readonly revision: number } | null,
  onFailed: (message: string) => void,
): (build: (stored: WorkflowUi) => WorkflowUi) => void {
  const { client } = useApi();
  const revision = useRef(start?.revision ?? null);
  const stored = useRef(start?.ui ?? null);
  const pending = useRef<((stored: WorkflowUi) => WorkflowUi) | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const busy = useRef(false);
  const alive = useRef(true);
  const failed = useRef(onFailed);
  useEffect(() => {
    failed.current = onFailed;
  });

  const run = useCallback(async (): Promise<void> => {
    if (busy.current) return;
    busy.current = true;
    const take = (): ((stored: WorkflowUi) => WorkflowUi) | null => {
      const build = pending.current;
      pending.current = null;
      return build;
    };
    try {
      // A change made while a save is out goes next, in the same loop.
      for (let build = take(); build !== null; build = take()) {
        const rev = revision.current;
        const base = stored.current;
        if (rev === null || base === null) return;
        try {
          try {
            const saved = await saveBuilderUi(client, workflowId, fits(build(base)), rev);
            revision.current = saved.revision;
            stored.current = saved.ui;
          } catch (e) {
            if (!(e instanceof ApiError) || e.code !== 'revision_conflict') throw e;
            const now = await getBuilderView(client, workflowId);
            const again = await saveBuilderUi(
              client,
              workflowId,
              fits(build(now.ui)),
              now.revision,
            );
            revision.current = again.revision;
            stored.current = again.ui;
          }
        } catch (e) {
          if (!alive.current) continue;
          // A layout over the caps fails the same way next time, so only other failures promise a retry.
          if (e instanceof LayoutTooLarge) failed.current(`${e.message}, so it isn't kept`);
          else
            failed.current(
              `${e instanceof Error ? e.message : String(e)}. It saves again on the next change`,
            );
        }
      }
    } finally {
      busy.current = false;
    }
  }, [client, workflowId]);

  const save = useCallback(
    (build: (stored: WorkflowUi) => WorkflowUi): void => {
      if (revision.current === null) return;
      pending.current = build;
      clearTimeout(timer.current);
      timer.current = setTimeout(() => void run(), LAYOUT_SAVE_DELAY_MS);
    },
    [run],
  );

  // Leaving the builder sends a waiting change at once rather than dropping it.
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      clearTimeout(timer.current);
      void run();
    };
  }, [run]);

  return save;
}
