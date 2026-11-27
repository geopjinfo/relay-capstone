import { useSyncExternalStore } from 'react';
import { useApi } from '../api/api-context.js';

export function useToken(): string | null {
  const { tokens } = useApi();
  return useSyncExternalStore(tokens.subscribe, tokens.get);
}
