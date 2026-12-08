import { useQuery } from '@tanstack/react-query';
import { useApi } from '../api/api-context.js';
import { listApprovalPage } from '../api/endpoints.js';
import {
  GETTING_STARTED_ITEMS,
  useGettingStartedPrefs,
  type GettingStartedItem,
} from '../getting-started/checklist.js';
import { useRecentRuns } from './use-overview.js';
import { queryKeys } from './query-keys.js';

/** Done, not done, or not known yet (still loading); a failed read counts as not done. */
export type ItemState = 'done' | 'todo' | 'unknown';

export interface GettingStarted {
  readonly items: Readonly<Record<GettingStartedItem, ItemState>>;
  readonly done: number;
  readonly total: number;
}

const state = (known: boolean, done: boolean): ItemState =>
  done ? 'done' : known ? 'todo' : 'unknown';

function useDecided(status: 'approved' | 'rejected'): { known: boolean; any: boolean } {
  const { client } = useApi();
  const query = useQuery({
    queryKey: queryKeys.gettingStartedApprovals(status),
    queryFn: ({ signal }) => listApprovalPage(client, status, null, signal),
    retry: false,
  });
  return { known: !query.isPending, any: (query.data?.approvals.length ?? 0) > 0 };
}

/**
 * The getting-started list's state (REQ-365), read from what the workspace already holds: only
 * GETs, so the list itself never starts a run or opens an approval. The runs read is the
 * overview's own recent-runs query, so the page asks once; the workflows list isn't read at
 * all, since the overview keeps off it (REQ-248), so the builder item is marked in the browser.
 */
export function useGettingStarted(): GettingStarted {
  const runs = useRecentRuns();
  const approved = useDecided('approved');
  const rejected = useDecided('rejected');
  const prefs = useGettingStartedPrefs();
  const items: Record<GettingStartedItem, ItemState> = {
    open_builder: prefs.builderOpened ? 'done' : 'todo',
    start_run: state(!runs.isPending, (runs.data?.runs.length ?? 0) > 0),
    // Either read settles it once it finds a decision; both must answer before "to do".
    decide_approval: state(approved.known && rejected.known, approved.any || rejected.any),
    see_sample_run: prefs.sampleSeen ? 'done' : 'todo',
  };
  const done = GETTING_STARTED_ITEMS.filter((id) => items[id] === 'done').length;
  return { items, done, total: GETTING_STARTED_ITEMS.length };
}
