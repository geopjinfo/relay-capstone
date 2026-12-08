import type { JSX } from 'react';
import { ApiError } from '../api/api-fetch.js';
import { ErrorBanner } from '../components/error-banner.js';
import { Loading } from '../components/loading.js';

export const SETTINGS_CARD =
  'grid min-w-0 gap-2 rounded-control border border-border bg-surface p-3 wrap-anywhere';
export const SETTINGS_LABEL = 'grid min-w-0 max-w-72 gap-1 label-caps';
export const SETTINGS_INPUT = 'min-w-0 font-sans text-sm tracking-normal normal-case';

/** The api's own words for a refusal; anything else gets a plain line. */
export function refusal(error: unknown, fallback: string): string {
  return error instanceof ApiError && error.code !== null ? error.message : fallback;
}

export function isForbidden(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403;
}

export function SettingsReadState({
  query,
  forbidden,
  unavailable,
}: {
  query: { isPending: boolean; error: unknown; refetch: () => Promise<unknown> };
  forbidden?: string;
  unavailable?: string;
}): JSX.Element {
  if (query.isPending) return <Loading />;
  if (isForbidden(query.error) && forbidden !== undefined) return <p>{forbidden}</p>;
  if (query.error instanceof ApiError && query.error.status === 404 && unavailable !== undefined)
    return <p>{unavailable}</p>;
  return (
    <ErrorBanner
      error={query.error}
      onRetry={() => {
        void query.refetch();
      }}
    />
  );
}
