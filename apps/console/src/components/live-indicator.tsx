import {
  notifyManager,
  onlineManager,
  useQueryClient,
  type QueryCache,
} from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useSyncExternalStore, type JSX } from 'react';
import { ApiError } from '../api/api-fetch.js';
import { useAnnounce } from '../app/announcer.js';
import { useLive } from '../app/live.js';

export type Connection = 'paused' | 'offline' | 'failing' | 'live';

/** Network trouble or a server error; a 4xx is the page's own business, not the connection's. */
function isConnectionError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  return error.status === null || error.status >= 500 || error.status === 408;
}

/**
 * When anything on screen last loaded and whether its last poll failed, as one string so the
 * cache's frequent events only re-render when one of them changes.
 */
export function cacheSnapshot(cache: QueryCache): string {
  let updatedAt = 0;
  let failing = false;
  for (const query of cache.getAll()) {
    if (query.getObserversCount() === 0) continue;
    updatedAt = Math.max(updatedAt, query.state.dataUpdatedAt);
    if (query.state.status === 'error' && isConnectionError(query.state.error)) failing = true;
  }
  return `${String(updatedAt)}:${failing ? '1' : '0'}`;
}

export function connectionOf(paused: boolean, online: boolean, failing: boolean): Connection {
  if (paused) return 'paused';
  if (!online) return 'offline';
  return failing ? 'failing' : 'live';
}

/** "Updated just now", "Updated 12 s ago", "Updated 3 min ago": coarse, it ticks each second. */
export function updatedText(updatedAt: number, now: number): string {
  if (updatedAt === 0) return 'Loading';
  const seconds = Math.max(0, Math.floor((now - updatedAt) / 1000));
  if (seconds < 5) return 'Updated just now';
  if (seconds < 60) return `Updated ${String(seconds)} s ago`;
  return `Updated ${String(Math.floor(seconds / 60))} min ago`;
}

const LINE: Record<Connection, string> = {
  paused: 'Paused',
  offline: 'Offline. Updates resume when the network is back.',
  failing: "Can't reach Relay. Retrying.",
  live: '',
};

function subscribeOnline(onChange: () => void): () => void {
  return onlineManager.subscribe(onChange);
}
function isOnline(): boolean {
  return onlineManager.isOnline();
}

function subscribeSecond(onChange: () => void): () => void {
  const timer = setInterval(onChange, 1000);
  return () => {
    clearInterval(timer);
  };
}
function currentSecond(): number {
  return Math.floor(Date.now() / 1000) * 1000;
}

/**
 * The top bar's live indicator for a signed-in tab (REQ-253a): a Live toggle that pauses every
 * poll on the page (WCAG 2.2.2), and how fresh the data is. The ticking stamp is not a live
 * region; losing and regaining the connection is said once through the announcer instead.
 */
export function LiveIndicator(): JSX.Element | null {
  const live = useLive();
  const cache = useQueryClient().getQueryCache();
  // A query can add a cache entry during render. Defer the indicator update until after that render.
  const subscribeCache = useCallback(
    (onChange: () => void) => cache.subscribe(notifyManager.batchCalls(onChange)),
    [cache],
  );
  const readCache = useCallback(() => cacheSnapshot(cache), [cache]);
  const snapshot = useSyncExternalStore(subscribeCache, readCache);
  const online = useSyncExternalStore(subscribeOnline, isOnline);
  const now = useSyncExternalStore(subscribeSecond, currentSecond);
  const announce = useAnnounce();
  const [updated, failingFlag] = snapshot.split(':');
  const connection = connectionOf(live?.paused ?? false, online, failingFlag === '1');

  const previous = useRef<Connection>(connection);
  useEffect(() => {
    const was = previous.current;
    previous.current = connection;
    if (was === connection) return;
    if (connection === 'offline' || connection === 'failing')
      announce('connection', LINE[connection]);
    else if (connection === 'live' && (was === 'offline' || was === 'failing')) {
      announce('connection', 'Reconnected. Updates are live again.');
    }
  }, [announce, connection]);

  if (live === null) return null;
  const line = connection === 'live' ? updatedText(Number(updated), now) : LINE[connection];
  const usingFallback =
    live.feed === 'polling' && (connection === 'live' || connection === 'failing');
  return (
    <div className="flex items-center gap-2 text-sm">
      <button
        type="button"
        aria-pressed={!live.paused}
        onClick={() => {
          live.setPaused(!live.paused);
        }}
        className="inline-flex cursor-pointer items-center gap-1.5 rounded-control border border-border-strong bg-surface px-2 py-0.5 text-fg hover:bg-hover aria-pressed:border-success-solid"
      >
        <span
          aria-hidden="true"
          className={`size-2 rounded-control border ${
            connection === 'live'
              ? 'border-success-solid bg-success-solid'
              : connection === 'paused'
                ? 'border-fg-muted bg-transparent'
                : 'border-warning-solid bg-warning-solid'
          }`}
        />
        Live <span className="visually-hidden">updates</span>
      </button>
      {/* Live and fresh says little on a phone, so its line goes to screen readers there; a problem stays in view. */}
      <span className={connection === 'live' ? 'text-fg-muted max-sm:sr-only' : 'text-fg'}>
        <span>{line}</span>
        {usingFallback && (
          <>
            {' '}
            · <span>Polling for updates.</span>
          </>
        )}
      </span>
    </div>
  );
}
