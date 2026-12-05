import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useCallback } from 'react';
import { ApiError } from '../api/api-fetch.js';
import type { VERBS } from '../copy/copy.js';
import { useCloseToast, useToast } from './toaster.js';

/** A change that can be taken back, and how to take it back (REQ-362). */
export interface UndoOffer {
  readonly title: string;
  readonly description?: string;
  readonly label: (typeof VERBS)['undo' | 'rollBack'];
  /** The reverse call. It runs on its own, not through the page's mutation. */
  readonly undo: () => Promise<unknown>;
  /** Said when the reverse call succeeds. */
  readonly done: string;
  /** Read again once the reverse call has answered, either way. */
  readonly refresh: readonly QueryKey[];
}

/** A reverse call the console stopped itself, with the reason to show. */
export class UndoRefused extends Error {}

function failure(error: unknown): string {
  if (error instanceof ApiError || error instanceof UndoRefused) return error.message;
  return 'The console hit an error it didn’t expect.';
}

// The open offer per target lives outside any page, so a page that was left and opened again
// still withdraws the offer it made before. `ended` counts credential ends: a reverse call that
// answers after one says nothing, so no toast reaches the next person at the browser.
const open = new Map<string, string>();
let ended = 0;

/** Forgets every offer when the token goes or a session ends; the toasts close separately. */
export function endUndoOffers(): void {
  ended += 1;
  open.clear();
}

/**
 * Offers an Undo toast for one target (a workflow, a schedule, the webhook list) at a time. The
 * reverse call runs from the toast and reports through toasts, which outlive the page, so pressing
 * Undo after leaving still says what happened. `withdraw` closes the target's open offer; a page
 * calls it as soon as another change to that target starts, so an older toast can't put back a
 * state that no longer came just before.
 */
export function useUndoToast(target: string): {
  offer: (offer: UndoOffer) => void;
  withdraw: () => void;
} {
  const toast = useToast();
  const close = useCloseToast();
  const queryClient = useQueryClient();

  const withdraw = useCallback(() => {
    const id = open.get(target);
    if (id !== undefined) close(id);
    open.delete(target);
  }, [close, target]);

  const offer = useCallback(
    (o: UndoOffer) => {
      withdraw();
      const id = toast({
        title: o.title,
        ...(o.description === undefined ? {} : { description: o.description }),
        action: {
          label: o.label,
          onAction: () => {
            if (open.get(target) === id) open.delete(target);
            const started = ended;
            const settle = (result: () => void): void => {
              if (started !== ended) return;
              for (const queryKey of o.refresh) void queryClient.invalidateQueries({ queryKey });
              result();
            };
            o.undo().then(
              () => {
                settle(() => toast({ title: o.done, tone: 'success' }));
              },
              (error: unknown) => {
                settle(() =>
                  toast({
                    title: `Couldn’t undo: ${o.title}`,
                    description: failure(error),
                    tone: 'error',
                  }),
                );
              },
            );
          },
        },
      });
      open.set(target, id);
    },
    [toast, withdraw, queryClient, target],
  );

  return { offer, withdraw };
}
