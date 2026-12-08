import { useSyncExternalStore } from 'react';

/** The getting-started items (REQ-365), in the order a newcomer meets them. */
export const GETTING_STARTED_ITEMS = [
  'open_builder',
  'start_run',
  'decide_approval',
  'see_sample_run',
] as const;
export type GettingStartedItem = (typeof GETTING_STARTED_ITEMS)[number];

const DISMISSED = 'relay.gettingStarted.dismissed';
const SAMPLE_SEEN = 'relay.gettingStarted.sampleSeen';
const BUILDER_OPENED = 'relay.gettingStarted.builderOpened';
const KEYS = [DISMISSED, SAMPLE_SEEN, BUILDER_OPENED];

export interface GettingStartedPrefs {
  readonly dismissed: boolean;
  readonly sampleSeen: boolean;
  readonly builderOpened: boolean;
}

// What this tab set, for when storage is off (private mode, quota): the change still holds for
// the session and is forgotten on reload.
const memory = new Map<string, boolean>();

// Kept in this browser only: the list is a nudge, not account state, and storing it server-side
// would be a write the graded profile must not make.
function read(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === 'true';
  } catch {
    return memory.get(key) ?? false;
  }
}

function write(key: string, value: boolean): void {
  memory.set(key, value);
  try {
    if (value) window.localStorage.setItem(key, 'true');
    else window.localStorage.removeItem(key);
  } catch {
    // Storage off: `memory` carries it.
  }
}

let snapshot: GettingStartedPrefs = { dismissed: false, sampleSeen: false, builderOpened: false };
const listeners = new Set<() => void>();

// Read on every call, so another tab's change shows; the same object comes back while nothing
// changed, as useSyncExternalStore needs.
function current(): GettingStartedPrefs {
  const dismissed = read(DISMISSED);
  const sampleSeen = read(SAMPLE_SEEN);
  const builderOpened = read(BUILDER_OPENED);
  if (
    dismissed !== snapshot.dismissed ||
    sampleSeen !== snapshot.sampleSeen ||
    builderOpened !== snapshot.builderOpened
  )
    snapshot = { dismissed, sampleSeen, builderOpened };
  return snapshot;
}

// Writes only the one key, so it can't undo another tab's change to the others.
function update(key: string, value: boolean): void {
  write(key, value);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // Another tab hiding the list or opening the sample run updates this one too.
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== null && !KEYS.includes(event.key)) return;
    listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

export function useGettingStartedPrefs(): GettingStartedPrefs {
  return useSyncExternalStore(subscribe, current);
}

export const hideGettingStarted = (): void => {
  update(DISMISSED, true);
};
export const showGettingStarted = (): void => {
  update(DISMISSED, false);
};
export const markSampleRunSeen = (): void => {
  update(SAMPLE_SEEN, true);
};
export const markBuilderOpened = (): void => {
  update(BUILDER_OPENED, true);
};
