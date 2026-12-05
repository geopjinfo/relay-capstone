import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useCallback, useRef } from 'react';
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

function failure(error: unknown): string {
  return error instanceof ApiError ? error.message : 'The console hit an error it didn’t expect.';
}

/**
 * Offers an Undo toast for one target at a time. The reverse call runs from the toast and reports
 * through toasts, which outlive the page, so pressing Undo after leaving still says what happened.
 * `withdraw` closes the open offer, which a page calls as soon as another change to the same
 * target starts, so an older toast can't put back a state that no longer came just before.
 */
export function useUndoToast(): {
  offer: (offer: UndoOffer) => void;
  withdraw: () => void;
} {
  const toast = useToast();
  const close = useCloseToast();
  const queryClient = useQueryClient();
  const open = useRef<string | null>(null);

  const withdraw = useCallback(() => {
    if (open.current !== null) close(open.current);
    open.current = null;
  }, [close]);

  const offer = useCallback(
    (o: UndoOffer) => {
      withdraw();
      const id = toast({
        title: o.title,
        ...(o.description === undefined ? {} : { description: o.description }),
        action: {
          label: o.label,
          onAction: () => {
            if (open.current === id) open.current = null;
            const refresh = (): void => {
              for (const queryKey of o.refresh) void queryClient.invalidateQueries({ queryKey });
            };
            o.undo().then(
              () => {
                refresh();
                toast({ title: o.done, tone: 'success' });
              },
              (error: unknown) => {
                refresh();
                toast({
                  title: `Couldn’t undo: ${o.title}`,
                  description: failure(error),
                  tone: 'error',
                });
              },
            );
          },
        },
      });
      open.current = id;
    },
    [toast, withdraw, queryClient],
  );

  return { offer, withdraw };
}
