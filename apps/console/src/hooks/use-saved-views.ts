import { useCallback, useState } from 'react';

/** A named filter set: the page's URL query, as it was when saved (REQ-246). */
export interface SavedView {
  name: string;
  query: string;
}

const MAX_VIEWS = 20;

function read(key: string): SavedView[] {
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(key) ?? '[]');
    if (!Array.isArray(raw)) return [];
    const items: readonly unknown[] = raw;
    // One view per name, newest first as saved, at most MAX_VIEWS, whatever the storage holds.
    const views: SavedView[] = [];
    for (const v of items) {
      if (views.length === MAX_VIEWS) break;
      if (typeof v !== 'object' || v === null || !('name' in v) || !('query' in v)) continue;
      const { name, query } = v;
      if (typeof name !== 'string' || typeof query !== 'string') continue;
      if (views.some((w) => w.name === name)) continue;
      views.push({ name, query });
    }
    return views;
  } catch {
    return [];
  }
}

function write(key: string, views: SavedView[]): boolean {
  try {
    window.localStorage.setItem(key, JSON.stringify(views));
    return true;
  } catch {
    return false;
  }
}

/**
 * Saved views kept in this browser's localStorage under `key`. They hold only filter values
 * already in the URL, never data, so the browser is a fine home; a blocked or full storage
 * keeps them for this page only. Saving a name that exists replaces it.
 */
export function useSavedViews(key: string): {
  views: SavedView[];
  save: (view: SavedView) => void;
  remove: (name: string) => void;
} {
  const [views, setViews] = useState(() => read(key));
  const save = useCallback(
    (view: SavedView) => {
      setViews((current) => {
        const next = [view, ...current.filter((v) => v.name !== view.name)].slice(0, MAX_VIEWS);
        write(key, next);
        return next;
      });
    },
    [key],
  );
  const remove = useCallback(
    (name: string) => {
      setViews((current) => {
        const next = current.filter((v) => v.name !== name);
        write(key, next);
        return next;
      });
    },
    [key],
  );
  return { views, save, remove };
}
