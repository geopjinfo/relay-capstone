import { createContext, useContext, type JSX, type ReactNode } from 'react';
import type { ApiClient } from './api-fetch.js';
import type { TokenStore } from './token-store.js';

export interface ApiServices {
  client: ApiClient;
  tokens: TokenStore;
}

const ApiContext = createContext<ApiServices | null>(null);

export function ApiProvider(props: { services: ApiServices; children: ReactNode }): JSX.Element {
  return <ApiContext.Provider value={props.services}>{props.children}</ApiContext.Provider>;
}

export function useApi(): ApiServices {
  const services = useContext(ApiContext);
  if (services === null) throw new Error('useApi needs an ApiProvider above it');
  return services;
}
