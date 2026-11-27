import { QueryClient } from '@tanstack/react-query';
import { ApiError } from '../api/api-fetch.js';

const MAX_RETRIES = 2;

/** Network errors, timeouts and 503 are worth another try; a 4xx never is (REQ-036, SAD 5.3). */
export function shouldRetry(failureCount: number, error: unknown): boolean {
  if (failureCount >= MAX_RETRIES || !(error instanceof ApiError)) return false;
  return error.kind !== 'http' || error.status === 503;
}

export function retryDelay(attempt: number, error: unknown): number {
  if (error instanceof ApiError && error.retryAfterMs !== null) return error.retryAfterMs;
  return Math.min(1000 * 2 ** attempt, 8000);
}

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: shouldRetry, retryDelay, staleTime: 0 },
      // Approve, reject and cancel are sent once; a retry could double a decision.
      mutations: { retry: 0 },
    },
  });
}
